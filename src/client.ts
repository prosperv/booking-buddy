import path from "node:path";
import { BrowserContext, Locator, Page } from "playwright";
import {
    AddPlayersResult,
    Booking,
    BookingFilters,
    BookingSession,
    ClientOptions,
    Credentials,
    PlayerAddOutcome,
    PlayerInput,
    PlayerRemoveOutcome,
    RemovePlayersResult,
    SwapPlayerResult,
} from "./types";
import { launchPersistentContext, closeBrowserContext } from "./browser";
import { manualLogin, restoreAuth, saveAuthIfLoggedIn } from "./auth";
import { credentialsFromEnv, shouldPromptManualLogin } from "./credentials";
import { navigateTo } from "./navigation";
import { authPath, courtReserveMyReservationsUrl, profileDir } from "./constants";
import { fileExists, pauseForAction } from "./utils";
import { collectBookingSessions, filterBookings } from "./booking";
import { getLoggedInUserName, isLoggedIn, loginWithCredentials, LOGIN_LINK_SELECTOR } from "./login";
import { createLogger, defaultLogFile, resolveLogDir, type Logger } from "./logger";
import { attachLoggerToContext } from "./log-context";
import { captureFailure } from "./capture";
import {
    clearMemberSearch,
    closeModal,
    confirmAddPlayer,
    matchPlayerOption,
    normalizePlayerName,
    openEditReservationModal,
    openReservationDetail,
    readModalPlayers,
    readPlayerOptions,
    removeMemberFromModal,
    saveReservation,
    searchNameError,
    selectPlayerOption,
    typePlayerSearch,
    verifyPlayerAdded,
} from "./players";

/** Unique values, in first-seen order, for the diagnostic a filter mismatch reports. */
function distinct(values: string[]): string[] {
    return [...new Set(values)];
}

/** 24-hour `HH:MM`, the form `BookingFilters.startTime` is compared against. */
function timeKey(date: Date): string {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

type RemoveLoopResult = {
    removed: string[];
    skipped: PlayerRemoveOutcome[];
    failed: PlayerRemoveOutcome[];
};

/**
 * Removes each requested player from the edit modal's pending roster. Outcomes
 * are accumulated into `result` rather than returned, so the caller can reuse
 * the same accumulator across a remove-then-add swap without tracking return
 * values per player.
 */
async function runRemoveLoop(
    modal: Locator,
    players: PlayerInput[],
    result: RemoveLoopResult,
    logger: Logger,
): Promise<void> {
    for (const { name } of players) {
        const outcome = await removeMemberFromModal(modal, name);
        await pauseForAction();

        if (outcome.status === "removed") {
            result.removed.push(outcome.name);
            logger.info("player removed", { event: "player-removed", name: outcome.name });
        } else if (outcome.status === "not-found") {
            result.skipped.push({ name, reason: "not-in-roster" });
            logger.info("player not in roster", { event: "player-skip", name, reason: "not-in-roster" });
        } else {
            result.failed.push({ name: outcome.name, reason: "not-removable" });
            logger.warn("player not removable", {
                event: "player-failed",
                name: outcome.name,
                reason: "not-removable",
            });
        }
    }
}

type AddLoopResult = {
    added: string[];
    skipped: PlayerAddOutcome[];
    failed: PlayerAddOutcome[];
};

/**
 * Adds each requested player to the edit modal's pending roster via the member
 * search. `roster` is the source of truth for the "already-added" check; it is
 * mutated in place as players are added so duplicates within the request are
 * caught. The caller must seed it with the current (post-removal, for a swap)
 * roster.
 */
async function runAddLoop(
    page: Page,
    modal: Locator,
    players: PlayerInput[],
    roster: string[],
    result: AddLoopResult,
    logger: Logger,
): Promise<void> {
    for (const { name, memberId } of players) {
        if (roster.some((existing) => normalizePlayerName(existing) === normalizePlayerName(name))) {
            result.skipped.push({ name, reason: "already-added" });
            logger.info("player already added", { event: "player-skip", name, reason: "already-added" });
            continue;
        }

        const tooShort = searchNameError(name);
        if (tooShort) {
            result.failed.push({ name, reason: "query-too-short" });
            logger.warn("player query too short", {
                event: "player-failed",
                name,
                reason: "query-too-short",
            });
            continue;
        }

        await typePlayerSearch(modal, name);
        await pauseForAction();

        const options = await readPlayerOptions(page);
        const match = matchPlayerOption(options, name, memberId);

        if (match.status === "exact" || match.status === "unique" || match.status === "by-id") {
            await selectPlayerOption(page, match.index);
            await pauseForAction();
            await confirmAddPlayer(page);

            if (await verifyPlayerAdded(modal, match.name)) {
                result.added.push(match.name);
                roster.push(match.name);
                logger.info("player added", {
                    event: "player-added",
                    name: match.name,
                    // Present only for an id-picked add, so the log shows which
                    // of two same-named members actually went on the court.
                    memberId,
                    byId: match.status === "by-id",
                });
            } else {
                // Report the requested `name` (not the resolved `match.name`) so
                // this failure lines up with the other add-failure outcomes
                // below, which all key off the name the caller asked for.
                result.failed.push({ name, reason: "not-added" });
                logger.warn("player not added", { event: "player-failed", name, reason: "not-added" });
            }
        } else if (match.status === "id-not-found") {
            // Not a `not-found`: the member was pinned by id precisely because a
            // same-named stranger is in the results, and falling back to names
            // here would book them instead.
            result.failed.push({ name, reason: "member-id-not-found", candidates: match.candidates });
            logger.warn("configured member id was not among the search results", {
                event: "player-failed",
                name,
                memberId,
                reason: "member-id-not-found",
                candidates: match.candidates,
            });
        } else if (match.status === "ambiguous") {
            result.failed.push({ name, reason: "ambiguous", candidates: match.candidates });
            logger.warn("player ambiguous", {
                event: "player-failed",
                name,
                reason: "ambiguous",
                candidates: match.candidates,
            });
        } else {
            result.failed.push({ name, reason: "not-found", candidates: match.candidates });
            logger.warn("player not found", {
                event: "player-failed",
                name,
                reason: "not-found",
                candidates: match.candidates,
            });
        }

        // A search that ended in a failure leaves the box full and the dropdown
        // open, so clear it before the next player or the save.
        if (match.status !== "exact" && match.status !== "unique" && match.status !== "by-id") {
            await clearMemberSearch(modal);
        }
    }
}

type ResolvedClientOptions = {
    authPath: string;
    profileDir: string;
    manualLogin: boolean;
    debugPause: boolean;
    credentials?: Credentials;
};

/**
 * Readiness targets for the bookings list, either of which is enough. The list
 * shell renders for an authenticated session (the new UI's "My Bookings"
 * heading); the portal's "LOG IN" link means the request bounced to the portal
 * because the saved session was stale — which is a usable page too (`isLoggedIn`
 * then reports it) rather than a hang, so waiting on the list shell alone would
 * stall `init()` for the full budget.
 */
const BOOKINGS_LIST_READY = ['h1:has-text("My Bookings")', '[data-testid="pending-disclosures"]', LOGIN_LINK_SELECTOR];

export class CourtReserveClient {
    private context?: BrowserContext;
    private page?: Page;
    private options: ResolvedClientOptions;
    private logger: Logger;
    private captureDir?: string;
    private initialized = false;
    private closing = false;
    private sigintHandler?: () => void;
    private sigtermHandler?: () => void;
    private beforeExitHandler?: () => void;

    constructor(options?: ClientOptions) {
        this.options = {
            authPath: options?.authPath ?? authPath,
            profileDir: options?.profileDir ?? profileDir,
            manualLogin: options?.manualLogin ?? false,
            debugPause: options?.debugPause ?? false,
            credentials: options?.credentials ?? credentialsFromEnv(),
        };
        this.logger = this.buildLogger(options?.logPath, options?.logLevel);
        this.captureDir =
            options?.logPath === false
                ? undefined
                : path.join(resolveLogDir(options?.logPath), "failures");
    }

    private buildLogger(logPath: string | false | undefined, logLevel?: string): Logger {
        if (logPath === false) {
            return createLogger({ level: logLevel });
        }
        const dir = resolveLogDir(logPath);
        return createLogger({ filePath: defaultLogFile(dir, "booking-buddy"), level: logLevel });
    }

    async init(): Promise<void> {
        this.initialized = true;
        this.logger.info("client init", {
            event: "init",
            authPath: this.options.authPath,
            profileDir: this.options.profileDir,
        });
        try {
            this.context = await launchPersistentContext(this.options.profileDir);
            attachLoggerToContext(this.context, this.logger, this.captureDir);
            this.registerShutdownHandlers();

            const hasSavedAuth = await fileExists(this.options.authPath);
            if (
                shouldPromptManualLogin({
                    hasSavedAuth,
                    manualLogin: this.options.manualLogin,
                    hasCredentials: this.options.credentials !== undefined,
                })
            ) {
                this.logger.info("manual login", { event: "manual-login" });
                await manualLogin(this.context, this.options.authPath);
            } else {
                // Only restore a file that exists: with credentials configured a
                // checkout with no saved session reaches this branch rather than
                // the manual-login one, and `restoreAuth` on a missing path is
                // an ENOENT.
                this.logger.info("restoring saved auth", { event: "restore-auth" });
                if (hasSavedAuth) {
                    await restoreAuth(this.context, this.options.authPath);
                }
            }

            this.page = await this.context.newPage();
            this.logger.info("navigate to My Reservations", { event: "navigate", url: courtReserveMyReservationsUrl });
            await navigateTo(this.page, courtReserveMyReservationsUrl, "CourtReserve My Reservations", BOOKINGS_LIST_READY);
            // A stale or missing session bounces to the portal, which
            // `navigateTo` accepts as ready — so the login state is only known
            // here, and this is the one place that can recover it unattended.
            await this.ensureLoggedIn();
            const loggedInUser = await getLoggedInUserName(this.page);
            this.logger.info("client ready", { event: "ready", url: courtReserveMyReservationsUrl, user: loggedInUser ?? null });

            if (this.options.debugPause) {
                await this.page.pause();
            }
        } catch (err) {
            const snapshot = this.page ? await captureFailure(this.page) : undefined;
            this.logger.error(`init failed: ${err instanceof Error ? err.message : err}`, {
                event: "init-failed",
                message: err instanceof Error ? err.message : String(err),
                stack: err instanceof Error ? err.stack : undefined,
                snapshot,
            });
            throw err;
        }
    }

    async close(): Promise<void> {
        if (this.closing) {
            return;
        }
        this.closing = true;
        this.removeShutdownHandlers();
        try {
            if (this.context) {
                await saveAuthIfLoggedIn(this.context, this.page, this.options.authPath).catch(
                    (err) => {
                        this.logger.warn(`save auth failed: ${err instanceof Error ? err.message : err}`, {
                            event: "save-auth-failed",
                            message: err instanceof Error ? err.message : String(err),
                        });
                        return false;
                    },
                );
                await closeBrowserContext(this.context);
            }
        } finally {
            this.context = undefined;
            this.page = undefined;
            this.closing = false;
            if (this.initialized) {
                this.logger.info("client closed", { event: "close" });
                this.logger.flush();
            }
        }
    }

    /**
     * Attaches process-level shutdown handlers so a running browser is closed
     * gracefully rather than orphaned. SIGINT/SIGTERM close the context and
     * re-exit with the conventional 128+signal code; `beforeExit` closes the
     * context when the event loop drains naturally.
     */
    private registerShutdownHandlers(): void {
        if (this.sigintHandler || this.sigtermHandler || this.beforeExitHandler) {
            return;
        }

        const gracefulExit = async (code: number) => {
            await this.close();
            process.exit(code);
        };

        this.sigintHandler = () => {
            void gracefulExit(130);
        };
        this.sigtermHandler = () => {
            void gracefulExit(143);
        };
        this.beforeExitHandler = () => {
            if (this.context && !this.closing) {
                void this.close();
            }
        };

        process.once("SIGINT", this.sigintHandler);
        process.once("SIGTERM", this.sigtermHandler);
        process.on("beforeExit", this.beforeExitHandler);
    }

    private removeShutdownHandlers(): void {
        if (this.sigintHandler) {
            process.removeListener("SIGINT", this.sigintHandler);
            this.sigintHandler = undefined;
        }
        if (this.sigtermHandler) {
            process.removeListener("SIGTERM", this.sigtermHandler);
            this.sigtermHandler = undefined;
        }
        if (this.beforeExitHandler) {
            process.removeListener("beforeExit", this.beforeExitHandler);
            this.beforeExitHandler = undefined;
        }
    }

    async getCurrentBookings(filters?: BookingFilters): Promise<Booking[]> {
        if (!this.page) {
            throw new Error("Client not initialized. Call init() first.");
        }

        const bookingSessions = await collectBookingSessions(this.page);
        let filtered: BookingSession[];
        try {
            filtered = filters ? filterBookings(bookingSessions, filters) : bookingSessions;
        } catch (err) {
            const snapshot = await captureFailure(this.page);
            this.logger.error(`filter bookings failed: ${err instanceof Error ? err.message : err}`, {
                event: "filter-failed",
                message: err instanceof Error ? err.message : String(err),
                stack: err instanceof Error ? err.stack : undefined,
                snapshot,
            });
            throw err;
        }
        // A filter that discards everything the scrape found is the failure mode
        // that looks like success: the caller reports zero bookings, concludes
        // there is nothing to reconcile, and exits 0. The only reason to believe
        // that is a mistyped filter, so say what was asked for and what the page
        // actually holds — a 24-hour time written as 12-hour, or a full weekday
        // against a site that abbreviates, is the usual cause.
        if (bookingSessions.length > 0 && filtered.length === 0) {
            this.logger.warn("the filter matched none of the bookings on the page", {
                event: "filter-matched-nothing",
                filters,
                scraped: bookingSessions.length,
                availableDays: distinct(bookingSessions.map((s) => s.dayOfWeek)),
                availableStartTimes: distinct(bookingSessions.map((s) => timeKey(s.startTime))),
                availableLocations: distinct(bookingSessions.map((s) => s.courtLocation)),
            });
        }
        return filtered.map((session) => {
            const { page: _, ...booking } = session;
            return booking;
        });
    }

    /**
     * Read-only access to the live `BrowserContext` for dev tooling that needs
     * raw Playwright/CDP access (currently `examples/capture-mhtml.ts`). Returns
     * `undefined` before `init()` and after `close()`. The caller must not
     * close the context itself — `close()` is the only teardown, since it is
     * also what persists the refreshed auth state.
     */
    getContext(): BrowserContext | undefined {
        return this.context;
    }

    /**
     * Read-only access to the page `init()` opened (the My Reservations tab the
     * user drives during a capture). Returns `undefined` before `init()` and
     * after `close()`. See `getContext()`.
     */
    getPage(): Page | undefined {
        return this.page;
    }

    /**
     * Whether the current page is on the authenticated bookings list. Callers
     * (e.g. a bot) can use this after `init()` to detect a stale or failed
     * session restore and decide to re-authenticate.
     */
    async isLoggedIn(): Promise<boolean> {
        if (!this.page) {
            throw new Error("Client not initialized. Call init() first.");
        }
        return isLoggedIn(this.page);
    }

    /**
     * The login state, re-authenticating with the configured credentials when
     * the session is not usable — a stale `auth.json`, a missing one, or a
     * session dropped mid-run. Returns `false` when it is not logged in and no
     * credentials are configured, which is the state every caller already
     * treats as "abort and tell a human". `init()` calls this after its first
     * navigation; the bot calls it again before doing work, since a run outlives
     * the session it started with.
     *
     * A failed credential login throws rather than falling back to the manual
     * prompt: the host that needs the fallback has no TTY to press Enter on, and
     * one that does can pass `manualLogin: true` instead.
     */
    async ensureLoggedIn(): Promise<boolean> {
        if (!this.page || !this.context) {
            throw new Error("Client not initialized. Call init() first.");
        }
        if (await isLoggedIn(this.page)) {
            return true;
        }
        const credentials = this.options.credentials;
        if (!credentials) {
            return false;
        }
        this.logger.info("logging in with credentials", {
            event: "credential-login",
            username: credentials.username,
        });
        try {
            await this.performCredentialLogin(credentials);
        } catch (err) {
            // The password is deliberately absent: only the username is logged.
            this.logger.error(`credential login failed: ${err instanceof Error ? err.message : err}`, {
                event: "credential-login-failed",
                username: credentials.username,
                message: err instanceof Error ? err.message : String(err),
            });
            throw err;
        }
        return true;
    }

    /**
     * Logs in with email/password credentials, then refreshes the saved auth
     * state and re-navigates to the bookings list so subsequent calls work.
     * Credential handling is left to the caller; the client only performs the
     * login.
     */
    async loginWithCredentials(username: string, password: string): Promise<void> {
        if (!this.page || !this.context) {
            throw new Error("Client not initialized. Call init() first.");
        }

        await this.performCredentialLogin({ username, password });
    }

    /**
     * The credential login itself: submit the form, persist the refreshed
     * cookies over the saved state, and return to the bookings list. Shared by
     * the explicit `loginWithCredentials` and the automatic recovery in
     * `ensureLoggedIn`, so both leave the page where later calls expect it.
     */
    private async performCredentialLogin(credentials: Credentials): Promise<void> {
        if (!this.page || !this.context) {
            throw new Error("Client not initialized. Call init() first.");
        }

        await loginWithCredentials(this.page, credentials.username, credentials.password);
        await this.context.storageState({ path: this.options.authPath });
        this.logger.info("navigate to My Reservations", { event: "navigate", url: courtReserveMyReservationsUrl });
        try {
            await navigateTo(this.page, courtReserveMyReservationsUrl, "CourtReserve My Reservations", BOOKINGS_LIST_READY);
        } catch (err) {
            const url = this.page.url();
            if (url.includes("/Disclosures/Pending/") || url.includes("/Online/Portal/")) {
                throw new Error(
                    `Credential login succeeded but the account is gated behind a pending disclosure/waiver ` +
                    `(URL: ${url}). Sign the outstanding waiver(s) for this account in a browser, then re-run.`,
                );
            }
            throw err;
        }
        // Credential login can land on the portal (e.g. an unsigned waiver or an
        // account-level gate) instead of the bookings list. Detect that here so
        // the run fails loudly with an actionable reason rather than scraping an
        // empty list and silently doing nothing.
        if (!(await isLoggedIn(this.page))) {
            const reason = this.page.url().includes("/Online/Bookings/List/")
                ? "the SPA did not establish a member session"
                : "the account is not reaching the bookings list (an unsigned waiver or account gate is likely blocking it)";
            throw new Error(`Credential login did not reach the bookings list: ${reason}. URL: ${this.page.url()}`);
        }
        this.logger.info("logged in with credentials", { event: "login-credentials" });
    }

    getPlayersFromBooking(booking: Booking): string[] {
        return booking.players;
    }

    /**
     * Opens the edit-reservation modal on a throwaway page and runs `run`
     * inside it. `run` reports whether the pending roster changed; when it did
     * the modal is saved once and the modal's own (post-edit) roster is
     * returned, otherwise the modal is closed unsaved and `booking.players` is
     * returned. The throwaway page is always closed in `finally`, leaving
     * `this.page` (the bookings list) untouched for later `getCurrentBookings()`
     * calls.
     */
    private async withEditModal(
        booking: Booking,
        run: (page: Page, modal: Locator) => Promise<boolean>,
    ): Promise<{ saved: boolean; confirmed: boolean; players: string[] }> {
        if (!booking.bookingId) {
            throw new Error("Booking is missing bookingId; cannot navigate to its detail page.");
        }
        if (!this.context) {
            throw new Error("Client not initialized. Call init() first.");
        }

        const page = await this.context.newPage();
        try {
            await openReservationDetail(page, booking.bookingId);
            const modal = await openEditReservationModal(page);
            await pauseForAction();
            this.logger.info("edit modal opened", { event: "modal-opened", bookingId: booking.bookingId });

            let changed: boolean;
            try {
                changed = await run(page, modal);
            } catch (err) {
                // Snapshot before the throwaway page is closed in `finally`: by the
                // time this error reaches the caller, the edit modal is gone and only
                // the bookings list would be left to capture. The edit-modal DOM is
                // the diagnostic that matters (e.g. whether the member-search box
                // rendered at all on a full reservation).
                const snapshot = await captureFailure(page);
                this.logger.error(
                    `edit failed for booking ${booking.bookingId}: ${err instanceof Error ? err.message : err}`,
                    {
                        event: "edit-failed",
                        bookingId: booking.bookingId,
                        message: err instanceof Error ? err.message : String(err),
                        stack: err instanceof Error ? err.stack : undefined,
                        snapshot,
                    },
                );
                throw err;
            }

            if (changed) {
                // Clear the search box and blur it first: the last search of a
                // run is always left in the widget (and a failed one leaves the
                // dropdown open on top of it), and Save has been seen to not
                // post at all from that state.
                await clearMemberSearch(modal);
                // The edit modal's member table is the roster the bot just
                // edited, so it is the source of truth for who is on the court.
                // The detail page (and the booking card) render trailing
                // markers the modal does not — "Peter Nguyen ??" / "Peter
                // Nguyen 🐧" — so read the names from the modal here, before
                // the save swaps it for the confirmation screen, rather than
                // re-navigating to the detail page and scraping its names.
                const players = await readModalPlayers(modal);
                const confirmed = await saveReservation(page);
                this.logger.info("reservation saved", {
                    event: "modal-saved",
                    bookingId: booking.bookingId,
                    confirmed,
                    players: players.length,
                });
                return { saved: true, confirmed, players };
            }

            await closeModal(page);
            this.logger.info("edit modal closed unsaved", {
                event: "modal-closed",
                bookingId: booking.bookingId,
            });
            // Nothing was clicked, so there is nothing to have gone unconfirmed.
            return { saved: false, confirmed: true, players: booking.players };
        } finally {
            await page.close().catch(() => undefined);
        }
    }

    async addPlayerToBooking(booking: Booking, player: PlayerInput): Promise<AddPlayersResult> {
        return this.addPlayersToBooking(booking, [player]);
    }

    /**
     * Adds players to a booking through the edit-reservation modal.
     *
     * Per-player problems (already added, not found, ambiguous, too short a
     * search) are reported in the result rather than thrown. Structural
     * failures — no session, missing bookingId, page/modal not loading, or a
     * failed save — still throw.
     */
    async addPlayersToBooking(booking: Booking, players: PlayerInput[]): Promise<AddPlayersResult> {
        const result: AddPlayersResult = {
            players: [],
            added: [],
            skipped: [],
            failed: [],
            saved: false,
        };

        const { saved, players: finalPlayers } = await this.withEditModal(booking, async (page, modal) => {
            const roster = await readModalPlayers(modal);
            await runAddLoop(page, modal, players, roster, result, this.logger);
            return result.added.length > 0;
        });

        result.saved = saved;
        result.players = finalPlayers;
        return result;
    }

    async removePlayerFromBooking(booking: Booking, player: PlayerInput): Promise<RemovePlayersResult> {
        return this.removePlayersFromBooking(booking, [player]);
    }

    /**
     * Removes players from a booking through the edit-reservation modal.
     *
     * Per-player problems (not in the roster, or not removable — e.g. the
     * reservation owner) are reported in the result rather than thrown.
     * Structural failures — no session, missing bookingId, page/modal not
     * loading, or a failed save — still throw.
     */
    async removePlayersFromBooking(booking: Booking, players: PlayerInput[]): Promise<RemovePlayersResult> {
        const result: RemovePlayersResult = {
            players: [],
            removed: [],
            skipped: [],
            failed: [],
            saved: false,
        };

        const { saved, players: finalPlayers } = await this.withEditModal(booking, async (_page, modal) => {
            await runRemoveLoop(modal, players, result, this.logger);
            return result.removed.length > 0;
        });

        result.saved = saved;
        result.players = finalPlayers;
        return result;
    }

    /**
     * Swaps players on a booking in a single edit-reservation session: removes
     * `playersToRemove`, then adds `playersToAdd`, then saves once.
     *
     * Per-player problems are reported in the result rather than thrown, in the
     * same shape as the add/remove methods. Structural failures — no session,
     * missing bookingId, page/modal not loading, or a failed save — still throw.
     */
    async swapPlayersOnBooking(
        booking: Booking,
        playersToRemove: PlayerInput[],
        playersToAdd: PlayerInput[],
    ): Promise<SwapPlayerResult> {
        const removeLoop: RemoveLoopResult = { removed: [], skipped: [], failed: [] };
        const addLoop: AddLoopResult = { added: [], skipped: [], failed: [] };

        const { saved, confirmed, players: finalPlayers } = await this.withEditModal(
            booking,
            async (page, modal) => {
                await runRemoveLoop(modal, playersToRemove, removeLoop, this.logger);

                // Seed the add loop from the post-removal roster. Using the opening
                // snapshot here would report a just-removed player as already-added.
                const roster = await readModalPlayers(modal);
                await runAddLoop(page, modal, playersToAdd, roster, addLoop, this.logger);

                return removeLoop.removed.length > 0 || addLoop.added.length > 0;
            },
        );

        return {
            players: finalPlayers,
            removed: removeLoop.removed,
            added: addLoop.added,
            skipped: [...removeLoop.skipped, ...addLoop.skipped],
            failed: [...removeLoop.failed, ...addLoop.failed],
            saved,
            confirmed,
        };
    }
}

import { Locator, Page } from "playwright";
import { humanClick } from "./interactions";
import { loggerFor } from "./log-context";
import { pendingRequests } from "./pending-requests";
import { parseDatetime, parseCourt, parsePlayers, parseBookingId } from "./parsers";
import { bookingListPopulateMs } from "./constants";
import { Booking, BookingFilters, BookingSession } from "./types";

/**
 * The booking card's root. The current CourtReserve UI marks each reservation
 * card with the class `booking-card-desktop` plus a per-card
 * `booking-card-desktop-<id>` suffix carrying the reservation id. The bare token
 * matches only the card roots: child elements use distinct tokens
 * (`booking-card-desktop-content`, `-header`, …) that are not this token, so a
 * class selector does not over-match.
 */
const BOOKING_CARD_SELECTOR = ".booking-card-desktop";

/**
 * Pulls the leading integer out of CourtReserve's "N Booking Found" label.
 * Pure half of `getBookingsFound`, split out so it can be unit tested.
 */
export function parseBookingCount(text: string): number {
    const match = text.match(/(\d+)/);
    return match ? Number(match[1]) : 0;
}

export async function getBookingsFound(page: Page): Promise<number> {
    const text = await page.getByText(/Bookings? Found/).innerText();
    return parseBookingCount(text);
}

/**
 * Assembles a `Booking` from the three raw row strings scraped off a card.
 * Pure half of `convertBookingCardToBookingSession`, split out so the
 * parser wiring can be unit tested without a browser.
 */
export function buildBooking(
    datetimeText: string,
    locationAndCourt: string,
    playersText: string,
    bookingId: string,
): Booking {
    const { dayOfWeek, startTime, endTime } = parseDatetime(datetimeText);
    const { courtNumber, courtLocation, courtNumbers } = parseCourt(locationAndCourt);
    const players = parsePlayers(playersText);

    return { bookingId, dayOfWeek, startTime, endTime, courtNumber, courtLocation, courtNumbers, players };
}

/**
 * Decides whether a booking card can be edited by the current user based on
 * the text of its action button. CourtReserve renders "Edit Reservation" for
 * bookings you own and "Details" for bookings someone else added you to.
 */
export function isEditableBooking(buttonText: string): boolean {
    return /edit/i.test(buttonText.trim());
}

/**
 * How many courts one reservation covers. CourtReserve renders one booking
 * card per reservation and lists every court in its court row as
 * `Mukilteo 8, Mukilteo 9, …`, so the span's length is the number of
 * courts held. Falls back to 1 so a booking scraped without a court row, or
 * built by hand in a test, is never given zero capacity.
 */
export function courtCount(booking: Booking): number {
    return Math.max(1, booking.courtNumbers?.length ?? 1);
}

export async function convertBookingCardToBookingSession(
    bookingCard: Locator,
): Promise<BookingSession | null> {
    // The card renders a single action button ("Edit Reservation" for bookings
    // you own, "Details" for ones someone else added you to). Its text decides
    // editability, exactly as the old `details-btn` did.
    const detailsButtonText = (await bookingCard.locator("button").first().textContent()) ?? "";
    if (!isEditableBooking(detailsButtonText)) {
        return null;
    }

    const cardClass = (await bookingCard.getAttribute("class")) ?? "";
    // Each data row is an icon immediately followed by its `.row-text` value.
    const datetimeText = (await bookingCard.locator("i.fa-calendar-clock + .row-text").textContent()) ?? "";
    const locationAndCourt = (await bookingCard.locator("i.fa-table-cells-large + .row-text").textContent()) ?? "";
    const playersText = (await bookingCard.locator("i.fa-user-group + .row-text").textContent()) ?? "";

    return {
        ...buildBooking(
            datetimeText,
            locationAndCourt,
            playersText,
            parseBookingId(cardClass),
        ),
        page: bookingCard.page(),
    };
}

export async function collectBookingSessions(page: Page): Promise<BookingSession[]> {
    // If the SPA never established a member session, the list stays on skeleton
    // cards forever and no marker ever appears. Fail fast with a clear signal
    // instead of burning the full populate timeout.
    try {
        const authState = await page.evaluate(() => {
            const w = window as { __CR_NET_ENTRY__?: () => { authState?: string } | null };
            const entry = typeof w.__CR_NET_ENTRY__ === "function" ? w.__CR_NET_ENTRY__() : null;
            return entry?.authState ?? null;
        });
        if (authState !== null && authState !== "member") {
            loggerFor(page).warn("bookings list not authenticated (SPA authState is not 'member'); skipping scrape", {
                event: "bookings-scrape-skipped",
                authState,
            });
            return [];
        }
    } catch {
        // Older pages without the SPA hook: carry on with the normal flow.
    }

    const bookingCard = page.locator(".booking-card-desktop:visible");
    // The readiness selector waits for the list container, which can be on
    // screen a beat before the cards render into it, so counting immediately
    // reads 0 — indistinguishable from an account with no bookings, and the
    // single most misleading thing this function could return. Wait for the
    // first card *or* the empty-state marker, which the site renders inside the
    // same container, so a genuinely empty list costs nothing. A third state
    // (neither marker, i.e. changed markup) falls through on the timeout and
    // keeps the old behaviour rather than failing the run.
    const emptyState = page.locator('[data-testid="no-bookings"]');
    const eitherMarker = page.locator(`${BOOKING_CARD_SELECTOR}, [data-testid="no-bookings"]`);

    const waitStartedAt = Date.now();
    let waitTimedOut = false;
    try {
        await eitherMarker.first().waitFor({ state: "visible", timeout: bookingListPopulateMs });
    } catch {
        waitTimedOut = true;
    }

    if (waitTimedOut && (await bookingCard.count()) === 0 && (await emptyState.count()) === 0) {
        loggerFor(page).warn("booking list did not populate in time; retrying once", {
            event: "booking-list-retry",
            timeoutMs: bookingListPopulateMs,
        });
        try {
            await eitherMarker.first().waitFor({ state: "visible", timeout: bookingListPopulateMs });
            waitTimedOut = false;
        } catch {
            waitTimedOut = true;
        }
    }

    const count = await bookingCard.count();
    const sawNoBookings = await emptyState.isVisible().catch(() => false);
    const containerPresent = (await page.locator('h1:has-text("My Bookings")').count()) > 0;
    const waitMs = Date.now() - waitStartedAt;
    const bookingSessions: BookingSession[] = [];

    for (let i = 0; i < count; i += 1) {
        const session = await convertBookingCardToBookingSession(bookingCard.nth(i));
        if (session) {
            bookingSessions.push(session);
        }
    }

    const pageTitle = await page.title().catch(() => "");
    const pageUrl = page.url();
    const scrapedLog: Record<string, unknown> = {
        event: "bookings-scraped",
        cards: count,
        editable: bookingSessions.length,
        timedOut: waitTimedOut,
        sawNoBookings,
        containerPresent,
        waitMs,
        url: pageUrl,
        title: pageTitle,
    };
    // When nothing was scraped, include outstanding requests so a slow XHR or
    // a stalled subresource is named rather than leaving "0 cards" unexplained.
    if (count === 0) {
        const pending = pendingRequests(page);
        if (pending.length > 0) scrapedLog.pending = pending;
    }
    loggerFor(page).info("bookings scraped", scrapedLog);

    if (count === 0) {
        const looksLikeWaf = /attention required|cloudflare|just a moment/i.test(pageTitle);
        if (looksLikeWaf) {
            loggerFor(page).warn("bookings page looks like a WAF/Cloudflare block page", {
                event: "bookings-waf-block",
                title: pageTitle,
                url: pageUrl,
            });
        } else if (waitTimedOut && !sawNoBookings && !containerPresent) {
            loggerFor(page).warn("bookings page did not render its list container; navigation or markup may have failed", {
                event: "bookings-no-container",
                title: pageTitle,
                url: pageUrl,
            });
        }
    }

    return bookingSessions;
}

/**
 * Normalizes a `BookingFilters.date` into a local-time Date.
 *
 * A bare `yyyy-mm-dd` string is parsed as LOCAL midnight rather than letting
 * `new Date()` treat it as UTC midnight, which would land on the previous day
 * in any negative-offset timezone (the club is US Pacific) and silently filter
 * out every booking. Throws on unparseable input instead of returning nothing.
 */
export function parseFilterDate(date: string | Date): Date {
    if (date instanceof Date) {
        if (Number.isNaN(date.getTime())) {
            throw new Error("Invalid date filter: received an invalid Date object.");
        }
        return date;
    }

    const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
    const parsed = isoDateOnly
        ? new Date(Number(isoDateOnly[1]), Number(isoDateOnly[2]) - 1, Number(isoDateOnly[3]))
        : new Date(date);

    if (Number.isNaN(parsed.getTime())) {
        throw new Error(`Invalid date filter: ${JSON.stringify(date)} could not be parsed.`);
    }

    return parsed;
}

/**
 * Generic over `Booking` so it can be tested with plain booking objects,
 * while callers still get `BookingSession[]` back when they pass sessions in.
 */
export function filterBookings<T extends Booking>(bookings: T[], filters?: BookingFilters): T[] {
    if (!filters) return bookings;

    const filterDate = filters.date === undefined ? undefined : parseFilterDate(filters.date);

    return bookings.filter((b) => {
        if (filters.weekday && b.dayOfWeek.toLowerCase() !== filters.weekday.toLowerCase()) {
            return false;
        }
        if (filterDate) {
            if (
                b.startTime.getFullYear() !== filterDate.getFullYear() ||
                b.startTime.getMonth() !== filterDate.getMonth() ||
                b.startTime.getDate() !== filterDate.getDate()
            ) {
                return false;
            }
        }
        if (filters.startTime) {
            const bStart = `${String(b.startTime.getHours()).padStart(2, "0")}:${String(b.startTime.getMinutes()).padStart(2, "0")}`;
            if (bStart !== filters.startTime) {
                return false;
            }
        }
        return true;
    });
}

export async function editBooking(page: Page): Promise<void> {
    const editReservationButton = page.locator(".booking-card-desktop button").first();
    loggerFor(page).info("click Edit Reservation", { event: "click", target: "Edit Reservation" });
    await humanClick(editReservationButton);
}

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Browser, Page } from "playwright";
import { getBookingsFound, collectBookingSessions } from "../../src/booking";
import { connectSharedBrowser, loadFixture } from "./setup";

describe("functional: booking scraping", () => {
    let browser: Browser;
    let page: Page;

    beforeAll(async () => {
        browser = await connectSharedBrowser();
        page = await browser.newPage();
    });

    afterAll(async () => {
        await page.close();
        await browser.close();
    });

    describe("getBookingsFound", () => {
        it("returns 4 for the four-booking page", async () => {
            await loadFixture(page, "bookings-nov.html");
            await expect(getBookingsFound(page)).resolves.toBe(4);
        });
    });

    describe("collectBookingSessions", () => {
        it("returns an empty array for a page with no booking cards", async () => {
            await loadFixture(page, "no-booking.html");
            const sessions = await collectBookingSessions(page);
            expect(sessions).toHaveLength(0);
        });

        it("returns one session per booking card", async () => {
            await loadFixture(page, "bookings-nov.html");
            const sessions = await collectBookingSessions(page);
            expect(sessions).toHaveLength(4);
        });

        it("parses id, weekday, court and times from the first booking", async () => {
            await loadFixture(page, "bookings-nov.html");
            const sessions = await collectBookingSessions(page);

            expect(sessions[0].bookingId).toBe("63603216");
            expect(sessions[0].dayOfWeek).toBe("Mon");
            expect(sessions[0].courtNumber).toBe(2);
            expect(sessions[0].courtLocation).toBe("Mukilteo");
            expect(sessions[0].startTime).toBeInstanceOf(Date);
            expect(sessions[0].endTime).toBeInstanceOf(Date);
        });

        it("parses the start and end times correctly", async () => {
            await loadFixture(page, "bookings-nov.html");
            const sessions = await collectBookingSessions(page);

            expect(sessions[0].startTime.getHours()).toBe(18);
            expect(sessions[0].startTime.getMinutes()).toBe(30);
            expect(sessions[0].endTime.getHours()).toBe(20);
            expect(sessions[0].endTime.getMinutes()).toBe(30);
        });

        it("parses the players from the booking", async () => {
            await loadFixture(page, "bookings-nov.html");
            const sessions = await collectBookingSessions(page);

            expect(sessions[0].players).toHaveLength(11);
            expect(sessions[0].players[0]).toBe("Lin Dan");
            expect(sessions[0].players[1]).toBe("Viktor Axelsen");
            expect(sessions[0].players).toContain("Lee Chong Wei");
        });

        it("reports every court on a multi-court booking", async () => {
            await loadFixture(page, "bookings-nov.html");
            const sessions = await collectBookingSessions(page);

            expect(sessions[0].courtNumbers).toEqual([2, 4, 5, 6, 7]);
            expect(sessions[0].courtNumber).toBe(2);
        });

        // Built inline rather than from test/data: the new capture is all
        // multi-court, owned cards, so a single-court card and a non-owned card
        // are hand-built with the current markup shape.
        const SINGLE_COURT_CARD = `
            <div>
              <div>1 Bookings Found</div>
              <div class="booking-card-desktop booking-card-desktop-999001">
                <div class="booking-card-desktop-actions">
                  <button><span>Edit Reservation</span></button>
                </div>
                <i class="fa fa-light fa-calendar-clock"></i><div class="row-text">Mon, Oct 19th,  6:30 PM - 8:30 PM</div>
                <i class="fa fa-light fa-table-cells-large"></i><div class="row-text">Mukilteo 10</div>
                <i class="fa fa-light fa-user-group"></i><div class="row-text">Viktor Axelsen, Chen Long</div>
              </div>
            </div>`;

        it("reports a single-court booking as a one-court span", async () => {
            await page.setContent(SINGLE_COURT_CARD);

            const sessions = await collectBookingSessions(page);

            expect(sessions).toHaveLength(1);
            expect(sessions[0].courtNumbers).toEqual([10]);
            expect(sessions[0].courtNumber).toBe(10);
            expect(sessions[0].courtLocation).toBe("Mukilteo");
        });

        const NOT_OWNED_CARD = `
            <div>
              <div>1 Bookings Found</div>
              <div class="booking-card-desktop booking-card-desktop-999002">
                <div class="booking-card-desktop-actions">
                  <button><span>Details</span></button>
                </div>
                <i class="fa fa-light fa-calendar-clock"></i><div class="row-text">Tue, Oct 20th,  6:30 PM - 8:30 PM</div>
                <i class="fa fa-light fa-table-cells-large"></i><div class="row-text">Mukilteo 1</div>
                <i class="fa fa-light fa-user-group"></i><div class="row-text">Lin Dan</div>
              </div>
            </div>`;

        it("skips bookings owned by someone else", async () => {
            await page.setContent(NOT_OWNED_CARD);

            const sessions = await collectBookingSessions(page);

            expect(sessions).toHaveLength(0);
        });
    });
});

/**
 * Unit tests for the Etap IV waitlist service (in-memory fallback). Covers the join/leave/
 * position contract, the lazy "seat freed" advancement that stands in for cron (Vercel's
 * free-tier cron only runs once a day, so this read-triggered path is the real mechanism),
 * and — given the lesson from Etap III — the concurrency guards from the start rather than
 * retrofitted after the fact.
 */
import { beforeEach, describe, expect, it } from "@jest/globals";
import { createReservation } from "@/app/lib/events-service";
import {
  joinWaitlist,
  getWaitlistStatus,
  leaveWaitlist,
  advanceWaitlistForEvent,
  handleBouncedOfferEmail,
  markWaitlistEntryDoneByReservationId,
} from "@/app/lib/waitlist-service";

const EVENT_ID = "waitlist-test";

function resetAll() {
  global._inMemoryStore = undefined;
  global._loyaltyMemoryStore = undefined;
  global._waitlistMemoryStore = undefined;
  global._waitlistSequenceCounters = undefined;
}

/** Reserves both seats of waitlist-test so it's sold out, returning the two reservations. */
async function sellOutEvent() {
  const r1 = await createReservation({
    eventId: EVENT_ID,
    seatIds: ["A1"],
    customerName: "Direct A1",
    email: "directa1@example.com",
  });
  const r2 = await createReservation({
    eventId: EVENT_ID,
    seatIds: ["A2"],
    customerName: "Direct A2",
    email: "directa2@example.com",
  });
  return [r1, r2];
}

function expireReservation(reservationId: string) {
  const reservation = global._inMemoryStore!.reservations.find((r) => r._id === reservationId)!;
  reservation.expiresAt = new Date(0);
}

function findEntryInStore(waitlistId: string) {
  return global._waitlistMemoryStore!.find((e) => e._id === waitlistId)!;
}

describe("Waitlist: joining", () => {
  beforeEach(resetAll);

  it("odrzuca zapis, gdy wydarzenie nie jest wyprzedane", async () => {
    await expect(
      joinWaitlist({ eventId: EVENT_ID, email: "a@example.com", customerName: "A" })
    ).rejects.toThrow("EVENT_NOT_SOLD_OUT");
  });

  it("pierwszy zapis na wyprzedanym wydarzeniu dostaje position 1", async () => {
    await sellOutEvent();
    const result = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    expect(result.position).toBe(1);
    expect(result.waitlistId).toBeTruthy();
  });

  it("kolejne zapisy dostają rosnące position", async () => {
    await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    const bob = await joinWaitlist({ eventId: EVENT_ID, email: "bob@example.com", customerName: "Bob" });
    const carol = await joinWaitlist({ eventId: EVENT_ID, email: "carol@example.com", customerName: "Carol" });
    expect([alice.position, bob.position, carol.position]).toEqual([1, 2, 3]);
  });
});

describe("Waitlist: status i position dynamicznie maleje", () => {
  beforeEach(resetAll);

  it("position bob'a maleje do 1, gdy alice się wypisuje", async () => {
    await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    const bob = await joinWaitlist({ eventId: EVENT_ID, email: "bob@example.com", customerName: "Bob" });

    expect((await getWaitlistStatus(bob.waitlistId))!.position).toBe(2);

    await leaveWaitlist(alice.waitlistId);

    expect((await getWaitlistStatus(bob.waitlistId))!.position).toBe(1);
  });

  it("getWaitlistStatus() zwraca null dla nieznanego id", async () => {
    expect(await getWaitlistStatus("00000000-0000-4000-8000-000000000000")).toBeNull();
  });
});

describe("Waitlist: wypisanie się", () => {
  beforeEach(resetAll);

  it("WAITING -> LEFT, i jest idempotentne", async () => {
    await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });

    await leaveWaitlist(alice.waitlistId);
    expect((await getWaitlistStatus(alice.waitlistId))!.status).toBe("left");

    await leaveWaitlist(alice.waitlistId); // no-op, nie powinno rzucić
    expect((await getWaitlistStatus(alice.waitlistId))!.status).toBe("left");
  });

  it("wypisanie się z aktywnej oferty zwalnia miejsce dla następnej osoby", async () => {
    const [r1] = await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    const bob = await joinWaitlist({ eventId: EVENT_ID, email: "bob@example.com", customerName: "Bob" });

    expireReservation(r1.reservationId);
    await advanceWaitlistForEvent(EVENT_ID);
    expect((await getWaitlistStatus(alice.waitlistId))!.status).toBe("offered");

    await leaveWaitlist(alice.waitlistId);

    const bobStatus = await getWaitlistStatus(bob.waitlistId);
    expect(bobStatus!.status).toBe("offered");
    expect(bobStatus!.reservationId).toBeTruthy();
  });
});

describe("Waitlist: zwolnienie miejsca ofertuje je pierwszej osobie w kolejce", () => {
  beforeEach(resetAll);

  it("gdy rezerwacja wygasa, pierwsza osoba z kolejki dostaje zwykłą rezerwację na to miejsce", async () => {
    const [r1] = await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    await joinWaitlist({ eventId: EVENT_ID, email: "bob@example.com", customerName: "Bob" });

    expireReservation(r1.reservationId);
    await advanceWaitlistForEvent(EVENT_ID);

    const status = await getWaitlistStatus(alice.waitlistId);
    expect(status!.status).toBe("offered");
    expect(status!.reservationId).toBeTruthy();
    expect(status!.offerExpiresAt).toBeTruthy();

    const reservation = global._inMemoryStore!.reservations.find((r) => r._id === status!.reservationId)!;
    expect(reservation.seatIds).toEqual(["A1"]);
    expect(reservation.email).toBe("alice@example.com");
    expect(reservation.status).toBe("RESERVED");
  });

  it("drugie zwolnione miejsce trafia do drugiej osoby w kolejce", async () => {
    const [r1, r2] = await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    const bob = await joinWaitlist({ eventId: EVENT_ID, email: "bob@example.com", customerName: "Bob" });

    expireReservation(r1.reservationId);
    expireReservation(r2.reservationId);
    await advanceWaitlistForEvent(EVENT_ID);

    const aliceStatus = await getWaitlistStatus(alice.waitlistId);
    const bobStatus = await getWaitlistStatus(bob.waitlistId);
    expect(aliceStatus!.status).toBe("offered");
    expect(bobStatus!.status).toBe("offered");
    expect(aliceStatus!.reservationId).not.toBe(bobStatus!.reservationId);

    const seatsOffered = [aliceStatus, bobStatus].map(
      (s) => global._inMemoryStore!.reservations.find((r) => r._id === s!.reservationId)!.seatIds[0]
    );
    expect(new Set(seatsOffered)).toEqual(new Set(["A1", "A2"]));
  });

  it("nikt w kolejce: zwolnione miejsce po prostu zostaje wolne", async () => {
    const [r1] = await sellOutEvent();
    expireReservation(r1.reservationId);
    await expect(advanceWaitlistForEvent(EVENT_ID)).resolves.toBeUndefined();
  });

  it("[race] 2 równoległe advanceWaitlistForEvent dla 2 zwolnionych miejsc: żadne miejsce nie trafia do dwóch osób naraz", async () => {
    const [r1, r2] = await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    const bob = await joinWaitlist({ eventId: EVENT_ID, email: "bob@example.com", customerName: "Bob" });

    expireReservation(r1.reservationId);
    expireReservation(r2.reservationId);

    await Promise.all([advanceWaitlistForEvent(EVENT_ID), advanceWaitlistForEvent(EVENT_ID)]);

    const aliceStatus = await getWaitlistStatus(alice.waitlistId);
    const bobStatus = await getWaitlistStatus(bob.waitlistId);
    expect(aliceStatus!.status).toBe("offered");
    expect(bobStatus!.status).toBe("offered");
    expect(aliceStatus!.reservationId).not.toBe(bobStatus!.reservationId);
  });

  it("gdy ktoś inny zdąży zająć zwolnione miejsce bezpośrednio, osoba z kolejki wraca na początek", async () => {
    const [r1] = await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });

    expireReservation(r1.reservationId);
    // Symulacja: ktoś inny bezpośrednio zajmuje A1 zanim kolejka zdąży je zaoferować.
    await createReservation({
      eventId: EVENT_ID,
      seatIds: ["A1"],
      customerName: "Faster Direct Customer",
      email: "faster@example.com",
    });

    await advanceWaitlistForEvent(EVENT_ID);

    const status = await getWaitlistStatus(alice.waitlistId);
    expect(status!.status).toBe("waiting");
    expect(status!.position).toBe(1);
    expect(status!.reservationId).toBeUndefined();
  });
});

describe("Waitlist: odbity mail (Resend email.bounced)", () => {
  beforeEach(resetAll);

  it("odbity mail oznacza wpis jako missed, wymusza wygaśnięcie i oferuje miejsce dalej", async () => {
    const [r1] = await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });
    const bob = await joinWaitlist({ eventId: EVENT_ID, email: "bob@example.com", customerName: "Bob" });

    expireReservation(r1.reservationId);
    await advanceWaitlistForEvent(EVENT_ID);
    expect((await getWaitlistStatus(alice.waitlistId))!.status).toBe("offered");

    await handleBouncedOfferEmail("alice@example.com");

    expect(findEntryInStore(alice.waitlistId).status).toBe("MISSED");
    const bobStatus = await getWaitlistStatus(bob.waitlistId);
    expect(bobStatus!.status).toBe("offered");
  });
});

describe("Waitlist: zakup oznacza wpis jako done", () => {
  beforeEach(resetAll);

  it("markWaitlistEntryDoneByReservationId() przełącza offered -> done", async () => {
    const [r1] = await sellOutEvent();
    const alice = await joinWaitlist({ eventId: EVENT_ID, email: "alice@example.com", customerName: "Alice" });

    expireReservation(r1.reservationId);
    await advanceWaitlistForEvent(EVENT_ID);
    const offered = await getWaitlistStatus(alice.waitlistId);
    expect(offered!.status).toBe("offered");

    await markWaitlistEntryDoneByReservationId(offered!.reservationId!);

    expect((await getWaitlistStatus(alice.waitlistId))!.status).toBe("done");
  });

  it("jest no-opem dla reservationId bez powiązanego wpisu na liście", async () => {
    await expect(markWaitlistEntryDoneByReservationId("some-unrelated-id")).resolves.toBeUndefined();
  });
});

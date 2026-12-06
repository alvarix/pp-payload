import { describe, it, expect, vi } from "vitest";
import type Stripe from "stripe";
import type { Payload } from "payload";
import {
	extractCaptureFromSession,
	capturePaymentStub,
	resolveJobType,
	resolveDeliveryMethod,
	WALKUP_CLIENT_EMAIL,
} from "../stripe-capture";

/** Minimal paid Checkout Session fixture. */
function makeSession(
	overrides: Record<string, unknown> = {},
): Stripe.Checkout.Session {
	return {
		id: "cs_test_123",
		object: "checkout.session",
		payment_status: "paid",
		amount_total: 15000,
		currency: "usd",
		payment_intent: "pi_test_456",
		customer: "cus_test_789",
		customer_details: { email: "buyer@example.com" },
		metadata: { job_type: "street", delivery_method: "pickup" },
		...overrides,
	} as unknown as Stripe.Checkout.Session;
}

describe("extractCaptureFromSession", () => {
	it("returns capture data for a paid session", () => {
		const result = extractCaptureFromSession(makeSession());

		expect(result).not.toBeNull();
		expect(result?.email).toBe("buyer@example.com");
		expect(result?.amountCents).toBe(15000);
		expect(result?.currency).toBe("usd");
		expect(result?.paymentIntentId).toBe("pi_test_456");
		expect(result?.checkoutSessionId).toBe("cs_test_123");
		expect(result?.customerId).toBe("cus_test_789");
		expect(result?.source).toBe("website");
	});

	it("returns null for an unpaid session", () => {
		expect(extractCaptureFromSession(makeSession({ payment_status: "unpaid" }))).toBeNull();
	});

	it("returns null for a no_payment_required session", () => {
		expect(
			extractCaptureFromSession(makeSession({ payment_status: "no_payment_required" })),
		).toBeNull();
	});

	it("resolves expanded payment_intent / customer objects to their ids", () => {
		const result = extractCaptureFromSession(
			makeSession({
				payment_intent: { id: "pi_expanded" },
				customer: { id: "cus_expanded" },
			}),
		);
		expect(result?.paymentIntentId).toBe("pi_expanded");
		expect(result?.customerId).toBe("cus_expanded");
	});

	it("falls back to customer_email when customer_details is absent", () => {
		const result = extractCaptureFromSession(
			makeSession({ customer_details: null, customer_email: "legacy@example.com" }),
		);
		expect(result?.email).toBe("legacy@example.com");
	});

	it("keeps email null when the session has none", () => {
		const result = extractCaptureFromSession(
			makeSession({ customer_details: null, customer_email: null }),
		);
		expect(result?.email).toBeNull();
	});
});

describe("resolveJobType / resolveDeliveryMethod", () => {
	it("accepts street/studio job types and rejects anything else", () => {
		expect(resolveJobType({ job_type: "street" })).toBe("street");
		expect(resolveJobType({ job_type: "studio" })).toBe("studio");
		expect(resolveJobType({ job_type: "mystery" })).toBeUndefined();
		expect(resolveJobType(undefined)).toBeUndefined();
	});

	it("accepts pickup/delivery and matches free-text pickup keywords", () => {
		expect(resolveDeliveryMethod({ delivery_method: "pickup" })).toBe("pickup");
		expect(resolveDeliveryMethod({ delivery_method: "delivery" })).toBe("delivery");
		expect(resolveDeliveryMethod({ delivery_method: "Local Pickup" })).toBe("pickup");
		expect(resolveDeliveryMethod({ delivery_method: "standard shipping" })).toBe("delivery");
		expect(resolveDeliveryMethod(undefined)).toBeUndefined();
	});

	it("exposes the shared walk-up placeholder email", () => {
		// One constant, not per-payment fakes — per-payment placeholder emails
		// would fragment the CRM into unmergeable single-use clients.
		expect(WALKUP_CLIENT_EMAIL).toBe("pos-walkup@petportraits.ink");
	});
});

describe("capturePaymentStub — walk-up relink (event-order race fix)", () => {
	const realEmail = "buyer@example.com";

	/** Fake Payload routing `find` on collection + email, recording `update`. */
	function makeFakePayload(opts: {
		existingJob?: Record<string, unknown>;
		walkupClientId?: number;
	}) {
		const calls = {
			create: [] as string[],
			update: [] as Array<{ collection: string; id: number; data: Record<string, unknown> }>,
		};
		const payload = {
			find: vi.fn(async ({ collection, where }: { collection: string; where?: { email?: { equals?: string } } }) => {
				if (collection === "jobs") {
					return { docs: opts.existingJob ? [opts.existingJob] : [] };
				}
				if (collection === "clients" && where?.email?.equals === WALKUP_CLIENT_EMAIL) {
					return { docs: [{ id: opts.walkupClientId ?? 619 }] };
				}
				return { docs: [] };
			}),
			create: vi.fn(async ({ collection }: { collection: string }) => {
				calls.create.push(collection);
				return { id: collection === "jobs" ? 500 : 700 };
			}),
			update: vi.fn(async ({ collection, id, data }: { collection: string; id: number; data: Record<string, unknown> }) => {
				calls.update.push({ collection, id, data });
				return { id, ...data };
			}),
		};
		return { payload: payload as unknown as Payload, calls };
	}

	const baseInput = {
		email: realEmail,
		amountCents: 16331,
		currency: "usd",
		paymentIntentId: "pi_race_test",
		checkoutSessionId: null,
		customerId: "cus_test",
		metadata: {},
		source: "pos" as const,
	};

	it("relinks a walk-up stub when the real email arrives on a later event", async () => {
		// Stub exists from payment_intent.succeeded (tap time, no email yet).
		const { payload, calls } = makeFakePayload({
			existingJob: { id: 503, stripe_payment_intent_id: "pi_race_test", client: 619 },
			walkupClientId: 619,
		});

		const result = await capturePaymentStub(payload, baseInput);

		expect(result.relinked).toBe(true);
		expect(result.duplicate).toBe(false);
		// The job was updated onto a client created for the real email.
		expect(calls.update).toContainEqual(
			expect.objectContaining({
				collection: "jobs",
				id: 503,
				data: expect.objectContaining({ client: 700, stripe_customer_id: "cus_test" }),
			}),
		);
	});

	it("stays duplicate (no relink) when the existing job already has a real client", async () => {
		const { payload, calls } = makeFakePayload({
			existingJob: { id: 503, stripe_payment_intent_id: "pi_race_test", client: 888 },
			walkupClientId: 619,
		});

		const result = await capturePaymentStub(payload, baseInput);

		expect(result.duplicate).toBe(true);
		expect(result.relinked).toBe(false);
		expect(calls.update.filter((u) => u.collection === "jobs")).toEqual([]);
	});

	it("stays duplicate when the later event carries no email either", async () => {
		const { payload, calls } = makeFakePayload({
			existingJob: { id: 503, stripe_payment_intent_id: "pi_race_test", client: 619 },
			walkupClientId: 619,
		});

		const result = await capturePaymentStub(payload, { ...baseInput, email: null });

		expect(result.duplicate).toBe(true);
		expect(result.relinked).toBe(false);
		expect(calls.update.filter((u) => u.collection === "jobs")).toEqual([]);
	});

	it("creates a new stub linked to the real client when no job exists", async () => {
		const { payload, calls } = makeFakePayload({ walkupClientId: 619 });

		const result = await capturePaymentStub(payload, baseInput);

		expect(result.duplicate).toBe(false);
		expect(result.relinked).toBe(false);
		// One client create (real email) + one job create.
		expect(calls.create).toEqual(["clients", "jobs"]);
	});
});
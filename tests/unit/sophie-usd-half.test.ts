import "../../apps/api/node_modules/reflect-metadata/Reflect.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currencyForVisitor } from "../../packages/core/src/currency";
import { planChargeCents } from "../../packages/core/src/monetization";
import { database } from "../../packages/db/src/index";
import { chargeDraftForUser, quoteCharge } from "../../apps/api/src/modules/payments/quote-charge";
import {
  assertSophieUsdTargets,
  parseSophieArgs,
  rollbackSophieUsdHalf,
  runSophieUsdHalf,
  type SophieUsdSnapshot,
} from "../../scripts/sophie-usd-half";

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const creatorIds: string[] = [];
const userIds: string[] = [];

const discounts = { 1: 0, 3: 10, 6: 20, 12: 30 } as const;
const brlBase = 3900;

async function destroyFixtures() {
  if (creatorIds.length) {
    await database.message.deleteMany({ where: { conversation: { creatorId: { in: creatorIds } } } });
    await database.conversation.deleteMany({ where: { creatorId: { in: creatorIds } } });
    await database.purchase.deleteMany({ where: { creatorId: { in: creatorIds } } });
    await database.subscription.deleteMany({ where: { creatorId: { in: creatorIds } } });
    await database.media.deleteMany({ where: { post: { creatorId: { in: creatorIds } } } });
    await database.post.deleteMany({ where: { creatorId: { in: creatorIds } } });
    await database.contentPack.deleteMany({ where: { creatorId: { in: creatorIds } } });
    await database.promotion.deleteMany({ where: { creatorId: { in: creatorIds } } });
    await database.plan.deleteMany({ where: { creatorId: { in: creatorIds } } });
    await database.creator.deleteMany({ where: { id: { in: creatorIds } } });
  }
  if (userIds.length) {
    await database.profile.deleteMany({ where: { userId: { in: userIds } } });
    await database.user.deleteMany({ where: { id: { in: userIds } } });
  }
}

afterAll(async () => {
  await destroyFixtures();
  await database.$disconnect();
});

async function createFan(label: string) {
  const user = await database.user.create({
    data: { email: `${label}-${suffix}@patrocino.test`, passwordHash: "test-only", role: "FAN" },
  });
  userIds.push(user.id);
  return user;
}

async function createCatalog(options: {
  label: string;
  multiMonth: "derived" | "stored";
  videoUsd?: number;
}) {
  const user = await database.user.create({
    data: {
      email: `${options.label}-${suffix}@patrocino.test`,
      passwordHash: "test-only",
      role: "CREATOR",
      profile: { create: { name: "Sophie Test", username: `${options.label}${suffix}` } },
      creator: {
        create: {
          status: "ACTIVE",
          category: "Lifestyle",
          defaultVideoPriceCents: 4900,
          defaultVideoPriceCentsUsd: 1900,
          guestVideoPriceCents: 5900,
          guestVideoPriceCentsUsd: 2400,
        },
      },
    },
    include: { creator: true, profile: true },
  });
  userIds.push(user.id);
  const creatorId = user.creator!.id;
  creatorIds.push(creatorId);
  const plans = [];
  for (const months of [1, 3, 6, 12] as const) {
    const baseUsd = 800 * months;
    const chargeUsd = planChargeCents({ priceCents: baseUsd, discountPercent: discounts[months] });
    const plan = await database.plan.create({
      data: {
        creatorId,
        name: months === 1 ? "Mensal" : `${months} meses`,
        description: "Plano",
        priceCents: brlBase * months,
        priceCentsUsd: options.multiMonth === "stored" ? chargeUsd : baseUsd,
        durationMonths: months,
        discountPercent: options.multiMonth === "stored" ? 0 : discounts[months],
        stripePriceId: `price_brl_${options.label}_${months}`,
        stripePriceIdUsd: `price_usd_${options.label}_${months}`,
        active: true,
      },
    });
    plans.push(plan);
  }
  const explicit = await database.post.create({
    data: {
      creatorId,
      caption: "Explicit video",
      visibility: "SUBSCRIBER_PPV",
      priceCents: 4900,
      priceCentsUsd: options.videoUsd ?? 1900,
      guestPriceCents: 5900,
      guestPriceCentsUsd: 2400,
      publishedAt: new Date(),
      media: { create: { kind: "VIDEO", storageKey: `test/${options.label}-explicit.mp4`, mimeType: "video/mp4" } },
    },
  });
  const inherited = await database.post.create({
    data: {
      creatorId,
      caption: "Inherited video",
      visibility: "PPV",
      priceCents: 4900,
      guestPriceCents: 5900,
      publishedAt: new Date(),
      media: { create: { kind: "VIDEO", storageKey: `test/${options.label}-inherited.mp4`, mimeType: "video/mp4" } },
    },
  });
  const photo = await database.post.create({
    data: {
      creatorId,
      caption: "Paid photo",
      visibility: "PPV",
      priceCents: 4900,
      priceCentsUsd: 1900,
      guestPriceCents: 5900,
      guestPriceCentsUsd: 2400,
      publishedAt: new Date(),
      media: { create: { kind: "IMAGE", storageKey: `test/${options.label}-photo.jpg`, mimeType: "image/jpeg" } },
    },
  });
  const free = await database.post.create({
    data: {
      creatorId,
      caption: "Free",
      visibility: "FREE",
      priceCentsUsd: 1900,
      publishedAt: new Date(),
    },
  });
  const removed = await database.post.create({
    data: {
      creatorId,
      caption: "Deleted video",
      visibility: "PPV",
      priceCents: 4900,
      priceCentsUsd: 1900,
      guestPriceCents: 5900,
      guestPriceCentsUsd: 2400,
      publishedAt: new Date(),
      deletedAt: new Date(),
    },
  });
  const pack = await database.contentPack.create({
    data: {
      creatorId,
      name: "Pack",
      description: "Seleção",
      priceCents: 14900,
      priceCentsUsd: 4900,
      active: true,
    },
  });
  return {
    username: user.profile!.username,
    creatorId,
    userId: user.id,
    plans,
    explicitId: explicit.id,
    inheritedId: inherited.id,
    photoId: photo.id,
    freeId: free.id,
    removedId: removed.id,
    packId: pack.id,
  };
}

describe("sophie-bennet USD prices", () => {
  it("defaults to dry-run and rejects extra targets", () => {
    expect(assertSophieUsdTargets().terms[3]).toEqual({ old: 2160, new: 1080 });
    expect(parseSophieArgs([]).mode).toBe("dry-run");
    expect(parseSophieArgs(["--dry-run"]).mode).toBe("dry-run");
    expect(parseSophieArgs(["--apply"])).toMatchObject({ mode: "apply" });
    expect(parseSophieArgs(["--rollback", "snap.json"])).toEqual({ mode: "rollback", snapshotPath: "snap.json" });
    expect(() => parseSophieArgs(["--apply", "--dry-run"])).toThrow(/either --apply or --dry-run/);
    expect(() => parseSophieArgs(["--creator", "someone-else"])).toThrow(/unknown argument/);
    expect(() => parseSophieArgs(["--rollback"])).toThrow(/snapshot json path/);
  });

  it("halves derived USD bases once, charges the new cents, and restores the snapshot", async () => {
    const usd = currencyForVisitor({ country: "US", locale: "en" });
    const brl = currencyForVisitor({ country: "BR" });
    expect(usd).toBe("USD");
    expect(brl).toBe("BRL");

    const sophie = await createCatalog({ label: "derived", multiMonth: "derived" });
    const other = await createCatalog({ label: "other", multiMonth: "derived" });
    const guest = await createFan("guest");
    const subscriber = await createFan("subscriber");
    await database.subscription.create({
      data: {
        fanId: subscriber.id,
        creatorId: sophie.creatorId,
        planId: sophie.plans[0]!.id,
        status: "ACTIVE",
        currentPeriodEnd: new Date(Date.now() + 86_400_000),
        currency: "USD",
      },
    });
    const purchase = await database.purchase.create({
      data: {
        buyerId: guest.id,
        creatorId: sophie.creatorId,
        kind: "SUBSCRIPTION",
        status: "PAID",
        amountCents: 800,
        currency: "USD",
        idempotencyKey: `hist-${suffix}`,
      },
    });
    const conversation = await database.conversation.create({
      data: { participantIds: [], fanId: guest.id, creatorId: sophie.creatorId },
    });
    const message = await database.message.create({
      data: {
        conversationId: conversation.id,
        senderId: sophie.userId,
        body: "PPV",
        ppvPriceCents: 4900,
        ppvPriceCentsUsd: 1900,
      },
    });
    const settingsBefore = await database.platformSettings.findUnique({ where: { id: "default" } });
    const purchaseBefore = await database.purchase.findUniqueOrThrow({ where: { id: purchase.id } });
    const messageBefore = await database.message.findUniqueOrThrow({ where: { id: message.id } });
    const otherPlanBefore = await database.plan.findUniqueOrThrow({ where: { id: other.plans[0]!.id } });
    const directory = await mkdtemp(path.join(tmpdir(), "sophie-usd-"));
    const snapshotPath = path.join(directory, "snapshot.json");

    try {
      const preview = await runSophieUsdHalf(database, { username: sophie.username, apply: false });
      expect(preview.multiMonth).toBe("derived");
      expect(preview.snapshotPath).toBeUndefined();
      expect(preview.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ entity: "plan", durationMonths: 1, field: "priceCentsUsd", from: 800, to: 400, derivedChargeFrom: 800, derivedChargeTo: 400 }),
          expect.objectContaining({ entity: "plan", durationMonths: 3, field: "priceCentsUsd", from: 2400, to: 1200, discountPercent: 10, derivedChargeFrom: 2160, derivedChargeTo: 1080 }),
          expect.objectContaining({ entity: "plan", durationMonths: 6, field: "priceCentsUsd", from: 4800, to: 2400, discountPercent: 20, derivedChargeFrom: 3840, derivedChargeTo: 1920 }),
          expect.objectContaining({ entity: "plan", durationMonths: 12, field: "priceCentsUsd", from: 9600, to: 4800, discountPercent: 30, derivedChargeFrom: 6720, derivedChargeTo: 3360 }),
          expect.objectContaining({ entity: "creator", field: "defaultVideoPriceCentsUsd", from: 1900, to: 950 }),
          expect.objectContaining({ entity: "creator", field: "guestVideoPriceCentsUsd", from: 2400, to: 1200 }),
          expect.objectContaining({ entity: "post", id: sophie.explicitId, field: "priceCentsUsd", from: 1900, to: 950 }),
          expect.objectContaining({ entity: "post", id: sophie.explicitId, field: "guestPriceCentsUsd", from: 2400, to: 1200 }),
          expect.objectContaining({ entity: "pack", id: sophie.packId, field: "priceCentsUsd", from: 4900, to: 2450 }),
        ]),
      );
      expect(preview.changes.some((change) => change.id === sophie.inheritedId)).toBe(false);
      expect(preview.changes.some((change) => change.id === sophie.freeId || change.id === sophie.removedId)).toBe(false);
      expect(preview.notes.some((note) => note.includes(sophie.inheritedId) && note.includes("1900 -> 950") && note.includes("2400 -> 1200"))).toBe(true);
      expect(preview.changes.every((change) => change.field.endsWith("Usd") || change.field.endsWith("CentsUsd"))).toBe(true);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).priceCentsUsd).toBe(800);

      const applied = await runSophieUsdHalf(database, { username: sophie.username, apply: true, snapshotPath });
      expect(applied.snapshotPath).toBe(snapshotPath);
      const snapshot = JSON.parse(await readFile(snapshotPath, "utf8")) as SophieUsdSnapshot;
      expect(snapshot.creatorUsername).toBe(sophie.username);
      expect(snapshot.changes.find((change) => change.durationMonths === 3)?.from).toBe(2400);

      const plans = await database.plan.findMany({ where: { creatorId: sophie.creatorId }, orderBy: { durationMonths: "asc" } });
      expect(plans.map((plan) => [plan.durationMonths, plan.priceCents, plan.priceCentsUsd, plan.discountPercent, plan.stripePriceId, plan.stripePriceIdUsd])).toEqual([
        [1, 3900, 400, 0, "price_brl_derived_1", "price_usd_derived_1"],
        [3, 11700, 1200, 10, "price_brl_derived_3", "price_usd_derived_3"],
        [6, 23400, 2400, 20, "price_brl_derived_6", "price_usd_derived_6"],
        [12, 46800, 4800, 30, "price_brl_derived_12", "price_usd_derived_12"],
      ]);
      expect(plans.map((plan) => planChargeCents({ priceCents: plan.priceCentsUsd, discountPercent: plan.discountPercent }))).toEqual([
        400, 1080, 1920, 3360,
      ]);
      expect(plans.map((plan) => planChargeCents(plan))).toEqual([3900, 10530, 18720, 32760]);

      const creator = await database.creator.findUniqueOrThrow({ where: { id: sophie.creatorId } });
      expect(creator).toMatchObject({
        defaultVideoPriceCents: 4900,
        defaultVideoPriceCentsUsd: 950,
        guestVideoPriceCents: 5900,
        guestVideoPriceCentsUsd: 1200,
      });
      const explicit = await database.post.findUniqueOrThrow({ where: { id: sophie.explicitId } });
      expect(explicit).toMatchObject({ priceCents: 4900, priceCentsUsd: 950, guestPriceCents: 5900, guestPriceCentsUsd: 1200 });
      const inherited = await database.post.findUniqueOrThrow({ where: { id: sophie.inheritedId } });
      expect(inherited.priceCentsUsd).toBeNull();
      expect(inherited.guestPriceCentsUsd).toBeNull();
      expect(inherited.priceCents).toBe(4900);
      const removed = await database.post.findUniqueOrThrow({ where: { id: sophie.removedId } });
      expect(removed.priceCentsUsd).toBe(1900);
      expect(removed.guestPriceCentsUsd).toBe(2400);
      expect((await database.post.findUniqueOrThrow({ where: { id: sophie.freeId } })).priceCentsUsd).toBe(1900);
      const photo = await database.post.findUniqueOrThrow({ where: { id: sophie.photoId } });
      expect(photo).toMatchObject({ priceCents: 4900, priceCentsUsd: 950, guestPriceCents: 5900, guestPriceCentsUsd: 1200 });
      expect((await database.contentPack.findUniqueOrThrow({ where: { id: sophie.packId } }))).toMatchObject({
        priceCents: 14900,
        priceCentsUsd: 2450,
      });

      const guestUser = await database.user.findUniqueOrThrow({ where: { id: guest.id } });
      const subscriberUser = await database.user.findUniqueOrThrow({ where: { id: subscriber.id } });
      const monthly = await chargeDraftForUser(guestUser, {
        creatorId: sophie.username,
        purpose: "subscription",
        subjectId: "monthly",
        idempotencyKey: `quote-monthly-${suffix}`,
      }, usd);
      const quarter = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "subscription", subjectId: "3" }, usd);
      const halfYear = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "subscription", subjectId: "6" }, usd);
      const year = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "subscription", subjectId: "12" }, usd);
      const guestVideo = await chargeDraftForUser(guestUser, {
        creatorId: sophie.username,
        purpose: "post",
        subjectId: sophie.explicitId,
        idempotencyKey: `quote-guest-${suffix}`,
      }, usd);
      const subscriberVideo = await quoteCharge(subscriberUser, { creatorId: sophie.username, purpose: "post", subjectId: sophie.explicitId }, usd);
      const inheritedGuest = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "post", subjectId: sophie.inheritedId }, usd);
      const pack = await chargeDraftForUser(guestUser, {
        creatorId: sophie.username,
        purpose: "pack",
        subjectId: sophie.packId,
        idempotencyKey: `quote-pack-${suffix}`,
      }, usd);
      expect(monthly).toMatchObject({ amountCents: 400, currency: "USD" });
      expect(quarter).toMatchObject({ amountCents: 1080, currency: "USD" });
      expect(halfYear).toMatchObject({ amountCents: 1920, currency: "USD" });
      expect(year).toMatchObject({ amountCents: 3360, currency: "USD" });
      expect(guestVideo).toMatchObject({ amountCents: 1200, currency: "USD" });
      expect(subscriberVideo).toMatchObject({ amountCents: 950, currency: "USD" });
      expect(inheritedGuest).toMatchObject({ amountCents: 1200, currency: "USD" });
      expect(pack).toMatchObject({ amountCents: 2450, currency: "USD" });

      const brlMonthly = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "subscription", subjectId: "monthly" }, brl);
      const brlGuest = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "post", subjectId: sophie.explicitId }, brl);
      const brlSubscriber = await quoteCharge(subscriberUser, { creatorId: sophie.username, purpose: "post", subjectId: sophie.explicitId }, brl);
      const brlInherited = await quoteCharge(subscriberUser, { creatorId: sophie.username, purpose: "post", subjectId: sophie.inheritedId }, brl);
      const brlPack = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "pack", subjectId: sophie.packId }, brl);
      expect(brlMonthly).toMatchObject({ amountCents: 3900, currency: "BRL" });
      expect(brlGuest).toMatchObject({ amountCents: 5900, currency: "BRL" });
      expect(brlSubscriber).toMatchObject({ amountCents: 4900, currency: "BRL" });
      expect(brlInherited).toMatchObject({ amountCents: 4900, currency: "BRL" });
      expect(brlPack).toMatchObject({ amountCents: 14900, currency: "BRL" });

      const again = await runSophieUsdHalf(database, { username: sophie.username, apply: true, snapshotPath: path.join(directory, "second.json") });
      expect(again.changes).toEqual([]);
      expect(again.snapshotPath).toBeUndefined();
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).priceCentsUsd).toBe(400);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[1]!.id } })).priceCentsUsd).toBe(1200);
      expect((await database.post.findUniqueOrThrow({ where: { id: sophie.explicitId } })).priceCentsUsd).toBe(950);
      expect((await database.contentPack.findUniqueOrThrow({ where: { id: sophie.packId } })).priceCentsUsd).toBe(2450);

      expect((await database.purchase.findUniqueOrThrow({ where: { id: purchase.id } })).amountCents).toBe(800);
      expect((await database.purchase.findUniqueOrThrow({ where: { id: purchase.id } })).updatedAt).toEqual(purchaseBefore.updatedAt);
      const messageAfter = await database.message.findUniqueOrThrow({ where: { id: message.id } });
      expect(messageAfter.ppvPriceCents).toBe(4900);
      expect(messageAfter.ppvPriceCentsUsd).toBe(1900);
      expect(messageAfter.updatedAt).toEqual(messageBefore.updatedAt);
      expect((await database.plan.findUniqueOrThrow({ where: { id: other.plans[0]!.id } })).updatedAt).toEqual(otherPlanBefore.updatedAt);
      expect((await database.plan.findUniqueOrThrow({ where: { id: other.plans[0]!.id } })).priceCentsUsd).toBe(800);
      expect((await database.contentPack.findUniqueOrThrow({ where: { id: other.packId } })).priceCentsUsd).toBe(4900);
      expect(await database.platformSettings.findUnique({ where: { id: "default" } })).toEqual(settingsBefore);

      const rolled = await rollbackSophieUsdHalf(database, snapshotPath, { username: sophie.username });
      expect(rolled.changes.some((change) => change.field === "priceCentsUsd" && change.from === 400 && change.to === 800)).toBe(true);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[1]!.id } })).priceCentsUsd).toBe(2400);
      expect((await database.creator.findUniqueOrThrow({ where: { id: sophie.creatorId } })).defaultVideoPriceCentsUsd).toBe(1900);
      expect((await database.post.findUniqueOrThrow({ where: { id: sophie.explicitId } })).guestPriceCentsUsd).toBe(2400);
      expect((await database.contentPack.findUniqueOrThrow({ where: { id: sophie.packId } })).priceCentsUsd).toBe(4900);
      const restoredQuote = await quoteCharge(guestUser, { creatorId: sophie.username, purpose: "subscription", subjectId: "3" }, usd);
      expect(restoredQuote.amountCents).toBe(2160);
      const secondRollback = await rollbackSophieUsdHalf(database, snapshotPath, { username: sophie.username });
      expect(secondRollback.changes).toEqual([]);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).priceCentsUsd).toBe(800);

      await database.plan.update({ where: { id: sophie.plans[0]!.id }, data: { priceCentsUsd: 400 } });
      const partialPath = path.join(directory, "partial.json");
      const partial = await runSophieUsdHalf(database, { username: sophie.username, apply: true, snapshotPath: partialPath });
      expect(partial.changes.some((change) => change.durationMonths === 1)).toBe(false);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).priceCentsUsd).toBe(400);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[1]!.id } })).priceCentsUsd).toBe(1200);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("replaces stored multi-month charges when discountPercent is zero", async () => {
    const sophie = await createCatalog({ label: "stored", multiMonth: "stored" });
    const directory = await mkdtemp(path.join(tmpdir(), "sophie-usd-stored-"));
    const snapshotPath = path.join(directory, "snapshot.json");
    try {
      const applied = await runSophieUsdHalf(database, { username: sophie.username, apply: true, snapshotPath });
      expect(applied.multiMonth).toBe("stored");
      const plans = await database.plan.findMany({ where: { creatorId: sophie.creatorId }, orderBy: { durationMonths: "asc" } });
      expect(plans.map((plan) => [plan.durationMonths, plan.priceCentsUsd, plan.discountPercent])).toEqual([
        [1, 400, 0],
        [3, 1080, 0],
        [6, 1920, 0],
        [12, 3360, 0],
      ]);
      expect(plans.map((plan) => planChargeCents(plan))).toEqual([3900, 11700, 23400, 46800]);
      const again = await runSophieUsdHalf(database, { username: sophie.username, apply: true });
      expect(again.changes).toEqual([]);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[1]!.id } })).priceCentsUsd).toBe(1080);
      await rollbackSophieUsdHalf(database, snapshotPath, { username: sophie.username });
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[1]!.id } })).priceCentsUsd).toBe(2160);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses an unexpected USD amount and writes nothing", async () => {
    const sophie = await createCatalog({ label: "refuse", multiMonth: "derived", videoUsd: 1800 });
    const directory = await mkdtemp(path.join(tmpdir(), "sophie-usd-refuse-"));
    const snapshotPath = path.join(directory, "snapshot.json");
    const before = await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } });
    try {
      await expect(runSophieUsdHalf(database, { username: sophie.username, apply: false })).rejects.toThrow(/1800/);
      await expect(
        runSophieUsdHalf(database, { username: sophie.username, apply: true, snapshotPath }),
      ).rejects.toThrow(/1800/);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).priceCentsUsd).toBe(800);
      expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).updatedAt).toEqual(before.updatedAt);
      expect((await database.contentPack.findUniqueOrThrow({ where: { id: sophie.packId } })).priceCentsUsd).toBe(4900);
      expect((await database.post.findUniqueOrThrow({ where: { id: sophie.explicitId } })).priceCentsUsd).toBe(1800);
      await expect(readFile(snapshotPath, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("continues when packs, a term plan, and post USD columns are absent", async () => {
    const user = await database.user.create({
      data: {
        email: `absent-${suffix}@patrocino.test`,
        passwordHash: "test-only",
        role: "CREATOR",
        profile: { create: { name: "Sophie Absent", username: `absent${suffix}` } },
        creator: {
          create: {
            status: "ACTIVE",
            category: "Lifestyle",
            defaultVideoPriceCents: 4900,
            defaultVideoPriceCentsUsd: 1900,
            guestVideoPriceCents: 5900,
            guestVideoPriceCentsUsd: 2400,
          },
        },
      },
      include: { creator: true, profile: true },
    });
    userIds.push(user.id);
    const creatorId = user.creator!.id;
    creatorIds.push(creatorId);
    const bare = await database.user.create({
      data: {
        email: `bare-${suffix}@patrocino.test`,
        passwordHash: "test-only",
        role: "CREATOR",
        profile: { create: { name: "Sophie Bare", username: `bare${suffix}` } },
        creator: {
          create: {
            status: "ACTIVE",
            category: "Lifestyle",
            defaultVideoPriceCents: 4900,
            defaultVideoPriceCentsUsd: 1900,
            guestVideoPriceCents: 5900,
            guestVideoPriceCentsUsd: 2400,
          },
        },
      },
      include: { creator: true, profile: true },
    });
    userIds.push(bare.id);
    creatorIds.push(bare.creator!.id);
    for (const months of [1, 3, 6] as const) {
      await database.plan.create({
        data: {
          creatorId,
          name: months === 1 ? "Mensal" : `${months} meses`,
          description: "Plano",
          priceCents: brlBase * months,
          priceCentsUsd: 800 * months,
          durationMonths: months,
          discountPercent: discounts[months],
          active: true,
        },
      });
      await database.plan.create({
        data: {
          creatorId: bare.creator!.id,
          name: months === 1 ? "Mensal" : `${months} meses`,
          description: "Plano",
          priceCents: brlBase * months,
          priceCentsUsd: 800 * months,
          durationMonths: months,
          discountPercent: discounts[months],
          active: true,
        },
      });
    }
    const post = await database.post.create({
      data: {
        creatorId,
        caption: "No USD columns",
        visibility: "PPV",
        priceCents: 4900,
        guestPriceCents: 5900,
        publishedAt: new Date(),
        media: { create: { kind: "VIDEO", storageKey: `test/absent-${suffix}.mp4`, mimeType: "video/mp4" } },
      },
    });
    const fan = await createFan("absent-fan");
    const directory = await mkdtemp(path.join(tmpdir(), "sophie-usd-absent-"));

    const preview = await runSophieUsdHalf(database, { username: user.profile!.username, apply: false });
    expect(preview.notes).toEqual(expect.arrayContaining([
      "no packs; nothing to change",
      "no 12-month plan; nothing to change",
      "no paid posts with their own USD prices; charges follow creator defaults",
    ]));
    expect(preview.changes.some((change) => change.entity === "pack" || change.durationMonths === 12 || change.id === post.id)).toBe(false);
    expect(preview.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity: "plan", durationMonths: 1, from: 800, to: 400 }),
      expect.objectContaining({ entity: "plan", durationMonths: 3, from: 2400, to: 1200, derivedChargeFrom: 2160, derivedChargeTo: 1080 }),
      expect.objectContaining({ entity: "creator", field: "defaultVideoPriceCentsUsd", from: 1900, to: 950 }),
    ]));

    const barePreview = await runSophieUsdHalf(database, { username: bare.profile!.username, apply: false });
    expect(barePreview.notes).toEqual(expect.arrayContaining(["no packs; nothing to change", "no paid posts; nothing to change", "no 12-month plan; nothing to change"]));

    try {
      await runSophieUsdHalf(database, { username: user.profile!.username, apply: true, snapshotPath: path.join(directory, "snapshot.json") });
      const plans = await database.plan.findMany({ where: { creatorId }, orderBy: { durationMonths: "asc" } });
      expect(plans.map((plan) => plan.durationMonths)).toEqual([1, 3, 6]);
      expect(plans.map((plan) => plan.priceCentsUsd)).toEqual([400, 1200, 2400]);
      expect(plans.map((plan) => plan.priceCents)).toEqual([3900, 11700, 23400]);
      const stored = await database.post.findUniqueOrThrow({ where: { id: post.id } });
      expect(stored.priceCentsUsd).toBeNull();
      expect(stored.guestPriceCentsUsd).toBeNull();
      expect(stored.priceCents).toBe(4900);
      expect(await database.contentPack.count({ where: { creatorId } })).toBe(0);
      const priced = await quoteCharge({ id: fan.id }, { creatorId, purpose: "post", subjectId: post.id }, "USD");
      expect(priced.subscriberCents).toBe(950);
      expect(priced.amountCents).toBe(1200);
      const brl = await quoteCharge({ id: fan.id }, { creatorId, purpose: "subscription", subjectId: "monthly" }, "BRL");
      expect(brl.amountCents).toBe(3900);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a pack whose USD price is neither 4900 nor 2450", async () => {
    const sophie = await createCatalog({ label: "badpack", multiMonth: "derived" });
    await database.contentPack.update({ where: { id: sophie.packId }, data: { priceCentsUsd: 3300 } });
    const before = await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } });
    await expect(runSophieUsdHalf(database, { username: sophie.username, apply: true })).rejects.toThrow(/3300/);
    expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).priceCentsUsd).toBe(800);
    expect((await database.plan.findUniqueOrThrow({ where: { id: sophie.plans[0]!.id } })).updatedAt).toEqual(before.updatedAt);
    expect((await database.contentPack.findUniqueOrThrow({ where: { id: sophie.packId } })).priceCentsUsd).toBe(3300);
  });
});

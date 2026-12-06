import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { catalogDefaults, ppvQuote } from "../packages/core/src/currency";
import { planChargeCents } from "../packages/core/src/monetization";
import { PrismaClient } from "../packages/db/src/index";

/**
 * Set sophie-bennet's USD catalog prices to the approved amounts.
 *
 * Dry-run is the default. Nothing is written until --apply. --apply updates
 * one transaction, writes a JSON snapshot of the previous USD values first,
 * and can be undone with --rollback. Targets are absolute cents. A second
 * --apply sees the new amounts and does not halve them again. A stored USD
 * amount that is neither the previous price nor the target aborts the run.
 * A missing pack, term plan, or paid-post USD column is a note. The rows
 * that do exist are still updated.
 *
 * Multi-month checkout charges are usually derived. Admin catalog saves store
 * priceCentsUsd = monthly USD cents × months and a separate discountPercent
 * (0 / 10 / 20 / 30). Quote and Stripe then charge
 * planChargeCents = round(priceCentsUsd × (1 - discountPercent / 100)),
 * which is $21.60 / $38.40 / $67.20 today and $10.80 / $19.20 / $33.60 after
 * the stored bases move from 2400 / 4800 / 9600 to 1200 / 2400 / 4800.
 * If a plan instead stores the charge itself and discountPercent is 0, only
 * that stored charge is replaced. discountPercent is never written.
 *
 * PPV USD amounts live on creator.defaultVideoPriceCentsUsd /
 * guestVideoPriceCentsUsd and, when set, on each paid post. Empty post USD
 * columns inherit the creator defaults (ppvQuote) and are not an error.
 * Pack USD lives on contentPack.priceCentsUsd. Zero pack rows is not an error.
 *
 * Stripe PaymentIntent amount and Checkout price unit_amount are the cents
 * quoteCharge reads from these columns (apps/api payments.module.ts,
 * payment-gateways.ts, billing.ts ensurePrice). This script does not call
 * Stripe and does not update Stripe price ids.
 *
 * Rows this script never writes: orders, subscriptions, purchases, payments,
 * commissions, ledger entries, conversions, payouts, webhook events,
 * messages, promotions, platform settings, BRL price columns, media, and
 * every other creator.
 *
 *   pnpm exec tsx scripts/sophie-usd-half.ts
 *   pnpm exec tsx scripts/sophie-usd-half.ts --apply --snapshot /tmp/sophie-usd-half.json
 *   pnpm exec tsx scripts/sophie-usd-half.ts --rollback /tmp/sophie-usd-half.json
 *
 * Point DATABASE_URL at the database you mean to change.
 */

const SOPHIE_USERNAME = "sophie-bennet";

const MONTHLY_USD = { old: 800, new: 400 } as const;
const VIDEO_USD = { old: 1900, new: 950 } as const;
const GUEST_USD = { old: 2400, new: 1200 } as const;
const PACK_USD = { old: 4900, new: 2450 } as const;

const TERMS = [1, 3, 6, 12] as const;
type Term = (typeof TERMS)[number];

/** Checkout cents for each term. Derived plans produce these from the stored base. */
const TERM_CHARGES: Record<Term, { old: number; new: number }> = {
  1: { old: 800, new: 400 },
  3: { old: 2160, new: 1080 },
  6: { old: 3840, new: 1920 },
  12: { old: 6720, new: 3360 },
};

const PAID_VISIBILITY = new Set(["PPV", "SUBSCRIBER_PPV"]);

export class SophieUsdHalfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SophieUsdHalfError";
  }
}

export type UsdField = "priceCentsUsd" | "defaultVideoPriceCentsUsd" | "guestVideoPriceCentsUsd";

export type SophieChange = {
  entity: "creator" | "plan" | "post" | "pack";
  id: string;
  field: UsdField;
  from: number;
  to: number;
  durationMonths?: Term;
  discountPercent?: number;
  derivedChargeFrom?: number;
  derivedChargeTo?: number;
};

export type SophieUsdSnapshot = {
  version: 1;
  creatorUsername: string;
  creatorId: string;
  multiMonth: "derived" | "stored";
  createdAt: string;
  changes: SophieChange[];
};

export type SophieUsdReport = {
  username: string;
  creatorId: string;
  mode: "dry-run" | "apply" | "rollback";
  multiMonth: "derived" | "stored";
  changes: SophieChange[];
  notes: string[];
  snapshotPath?: string;
};

type PlanRow = {
  id: string;
  priceCents: number;
  priceCentsUsd: number;
  durationMonths: number;
  discountPercent: number;
  active: boolean;
};

type PostRow = {
  id: string;
  visibility: string;
  priceCents: number | null;
  priceCentsUsd: number | null;
  guestPriceCents: number | null;
  guestPriceCentsUsd: number | null;
  deletedAt: Date | null;
  media: { kind: string }[];
};

type PackRow = {
  id: string;
  priceCents: number;
  priceCentsUsd: number;
  active: boolean;
};

type CreatorRow = {
  id: string;
  defaultVideoPriceCents: number;
  defaultVideoPriceCentsUsd: number;
  guestVideoPriceCents: number | null;
  guestVideoPriceCentsUsd: number | null;
  plans: PlanRow[];
  posts: PostRow[];
  contentPacks: PackRow[];
  promotions: { id: string; name: string; discountPercent: number; active: boolean; startsAt: Date; endsAt: Date }[];
};

type Writer = Omit<PrismaClient, "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends">;

function isTerm(months: number): months is Term {
  return months === 1 || months === 3 || months === 6 || months === 12;
}

function storedUsd(value: number | null | undefined, label: string) {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 0) throw new SophieUsdHalfError(`${label} is not a whole cent amount`);
  return value === 0 ? null : value;
}

/** Fail closed if the published charges ever drift from the monthly base and term discounts. */
export function assertSophieUsdTargets() {
  for (const months of TERMS) {
    const discount = catalogDefaults.termDiscounts[months];
    const oldCharge = planChargeCents({ priceCents: MONTHLY_USD.old * months, discountPercent: discount });
    const newCharge = planChargeCents({ priceCents: MONTHLY_USD.new * months, discountPercent: discount });
    if (oldCharge !== TERM_CHARGES[months].old || newCharge !== TERM_CHARGES[months].new) {
      throw new SophieUsdHalfError(
        `${months}-month USD charge ${oldCharge}/${newCharge} does not match ${TERM_CHARGES[months].old}/${TERM_CHARGES[months].new}`,
      );
    }
  }
  return { monthly: MONTHLY_USD, video: VIDEO_USD, guest: GUEST_USD, pack: PACK_USD, terms: TERM_CHARGES };
}

function classifyPlan(plan: PlanRow): "derived" | "stored" {
  if (!isTerm(plan.durationMonths)) {
    throw new SophieUsdHalfError(`plan ${plan.id} durationMonths=${plan.durationMonths} is outside 1, 3, 6, and 12`);
  }
  const months = plan.durationMonths;
  const discount = catalogDefaults.termDiscounts[months];
  const baseOld = MONTHLY_USD.old * months;
  const baseNew = MONTHLY_USD.new * months;
  const derived = plan.discountPercent === discount && (plan.priceCentsUsd === baseOld || plan.priceCentsUsd === baseNew);
  const stored =
    plan.discountPercent === 0 &&
    (plan.priceCentsUsd === TERM_CHARGES[months].old || plan.priceCentsUsd === TERM_CHARGES[months].new);
  if (months === 1) {
    if (!derived && !stored) {
      throw new SophieUsdHalfError(
        `plan ${plan.id} monthly priceCentsUsd=${plan.priceCentsUsd} discountPercent=${plan.discountPercent}, expected ${MONTHLY_USD.old} or ${MONTHLY_USD.new} at 0%`,
      );
    }
    return "derived";
  }
  if (derived === stored) {
    throw new SophieUsdHalfError(
      `plan ${plan.id} (${months} months) priceCentsUsd=${plan.priceCentsUsd} discountPercent=${plan.discountPercent} is neither derived base ${baseOld}/${baseNew} at ${discount}% nor stored charge ${TERM_CHARGES[months].old}/${TERM_CHARGES[months].new} at 0%`,
    );
  }
  return derived ? "derived" : "stored";
}

function targetFor(plan: PlanRow, kind: "derived" | "stored") {
  if (!isTerm(plan.durationMonths)) throw new SophieUsdHalfError(`plan ${plan.id} has an unsupported duration`);
  if (plan.durationMonths === 1 || kind === "derived") return MONTHLY_USD.new * plan.durationMonths;
  return TERM_CHARGES[plan.durationMonths].new;
}

function quoteUsd(
  post: PostRow,
  creator: CreatorRow,
  subscribed: boolean,
) {
  return ppvQuote({
    currency: "USD",
    subscribed,
    subscriberBrl: post.priceCents,
    subscriberUsd: post.priceCentsUsd,
    guestBrl: post.guestPriceCents,
    guestUsd: post.guestPriceCentsUsd,
    defaultSubscriberBrl: creator.defaultVideoPriceCents,
    defaultSubscriberUsd: creator.defaultVideoPriceCentsUsd,
    defaultGuestBrl: creator.guestVideoPriceCents,
    defaultGuestUsd: creator.guestVideoPriceCentsUsd,
  });
}

function withUpdates(creator: CreatorRow, changes: SophieChange[]): CreatorRow {
  const next: CreatorRow = {
    ...creator,
    plans: creator.plans.map((plan) => ({ ...plan })),
    posts: creator.posts.map((post) => ({ ...post, media: post.media })),
    contentPacks: creator.contentPacks.map((pack) => ({ ...pack })),
    promotions: creator.promotions,
  };
  for (const change of changes) {
    if (change.entity === "creator" && change.field === "defaultVideoPriceCentsUsd") next.defaultVideoPriceCentsUsd = change.to;
    if (change.entity === "creator" && change.field === "guestVideoPriceCentsUsd") next.guestVideoPriceCentsUsd = change.to;
    if (change.entity === "post") {
      const post = next.posts.find((item) => item.id === change.id);
      if (!post) throw new SophieUsdHalfError(`post ${change.id} disappeared while planning`);
      if (change.field === "priceCentsUsd") post.priceCentsUsd = change.to;
      if (change.field === "guestPriceCentsUsd") post.guestPriceCentsUsd = change.to;
    }
  }
  return next;
}

function planUpdates(creator: CreatorRow) {
  assertSophieUsdTargets();
  const changes: SophieChange[] = [];
  const notes: string[] = [];
  const kinds = new Set<"derived" | "stored">();

  for (const plan of creator.plans) {
    if (plan.priceCentsUsd <= 0) {
      notes.push(`plan ${plan.id} (${plan.durationMonths} months) has no USD price and was left unchanged`);
      continue;
    }
    if (!isTerm(plan.durationMonths)) {
      throw new SophieUsdHalfError(
        `plan ${plan.id} durationMonths=${plan.durationMonths} priceCentsUsd=${plan.priceCentsUsd} is outside the 1/3/6/12 month catalog`,
      );
    }
    const kind = classifyPlan(plan);
    if (plan.durationMonths !== 1) kinds.add(kind);
    const target = targetFor(plan, kind);
    const chargeNow = planChargeCents({ priceCents: plan.priceCentsUsd, discountPercent: plan.discountPercent });
    const chargeNext = planChargeCents({ priceCents: target, discountPercent: plan.discountPercent });
    if (chargeNext !== TERM_CHARGES[plan.durationMonths].new) {
      throw new SophieUsdHalfError(
        `plan ${plan.id} would charge ${chargeNext} cents instead of ${TERM_CHARGES[plan.durationMonths].new}`,
      );
    }
    const expectedNow = plan.priceCentsUsd === target ? TERM_CHARGES[plan.durationMonths].new : TERM_CHARGES[plan.durationMonths].old;
    if (chargeNow !== expectedNow) {
      throw new SophieUsdHalfError(`plan ${plan.id} currently charges ${chargeNow} cents, expected ${expectedNow}`);
    }
    if (plan.priceCentsUsd !== target) {
      changes.push({
        entity: "plan",
        id: plan.id,
        field: "priceCentsUsd",
        from: plan.priceCentsUsd,
        to: target,
        durationMonths: plan.durationMonths,
        discountPercent: plan.discountPercent,
        derivedChargeFrom: chargeNow,
        derivedChargeTo: chargeNext,
      });
    }
  }

  for (const months of TERMS) {
    const present = creator.plans.some((plan) => plan.durationMonths === months && plan.priceCentsUsd > 0);
    if (!present) notes.push(`no ${months}-month plan; nothing to change`);
  }
  if (kinds.size > 1) {
    throw new SophieUsdHalfError("multi-month plans mix derived bases and stored charges");
  }
  const multiMonth = kinds.values().next().value ?? "derived";

  if (creator.defaultVideoPriceCentsUsd !== VIDEO_USD.old && creator.defaultVideoPriceCentsUsd !== VIDEO_USD.new) {
    throw new SophieUsdHalfError(
      `creator defaultVideoPriceCentsUsd is ${creator.defaultVideoPriceCentsUsd}, expected ${VIDEO_USD.old} or ${VIDEO_USD.new}`,
    );
  }
  if (creator.defaultVideoPriceCentsUsd === VIDEO_USD.old) {
    changes.push({
      entity: "creator",
      id: creator.id,
      field: "defaultVideoPriceCentsUsd",
      from: VIDEO_USD.old,
      to: VIDEO_USD.new,
    });
  }
  const guestDefault = storedUsd(creator.guestVideoPriceCentsUsd, "creator guestVideoPriceCentsUsd");
  if (guestDefault != null && guestDefault !== GUEST_USD.old && guestDefault !== GUEST_USD.new) {
    throw new SophieUsdHalfError(
      `creator guestVideoPriceCentsUsd is ${guestDefault}, expected ${GUEST_USD.old}, ${GUEST_USD.new}, or empty`,
    );
  }
  if (guestDefault === GUEST_USD.old) {
    changes.push({
      entity: "creator",
      id: creator.id,
      field: "guestVideoPriceCentsUsd",
      from: GUEST_USD.old,
      to: GUEST_USD.new,
    });
  }

  const livePaid = creator.posts.filter((post) => post.deletedAt == null && PAID_VISIBILITY.has(post.visibility));
  if (livePaid.length === 0) notes.push("no paid posts; nothing to change");
  else if (!livePaid.some((post) => (post.priceCentsUsd ?? 0) > 0 || (post.guestPriceCentsUsd ?? 0) > 0)) {
    notes.push("no paid posts with their own USD prices; charges follow creator defaults");
  }
  for (const post of livePaid) {
    const subscriber = storedUsd(post.priceCentsUsd, `post ${post.id} priceCentsUsd`);
    const guest = storedUsd(post.guestPriceCentsUsd, `post ${post.id} guestPriceCentsUsd`);
    if (subscriber != null && subscriber !== VIDEO_USD.old && subscriber !== VIDEO_USD.new) {
      throw new SophieUsdHalfError(
        `post ${post.id} priceCentsUsd is ${subscriber}, expected ${VIDEO_USD.old}, ${VIDEO_USD.new}, or empty`,
      );
    }
    if (guest != null && guest !== GUEST_USD.old && guest !== GUEST_USD.new) {
      throw new SophieUsdHalfError(
        `post ${post.id} guestPriceCentsUsd is ${guest}, expected ${GUEST_USD.old}, ${GUEST_USD.new}, or empty`,
      );
    }
    const beforeSub = quoteUsd(post, creator, true).subscriberCents;
    const beforeGuest = quoteUsd(post, creator, false).amountCents;
    if (beforeSub !== VIDEO_USD.old && beforeSub !== VIDEO_USD.new) {
      throw new SophieUsdHalfError(`post ${post.id} USD subscriber charge is ${beforeSub} cents, expected ${VIDEO_USD.old} or ${VIDEO_USD.new}`);
    }
    if ((guest != null || guestDefault != null) && beforeGuest !== GUEST_USD.old && beforeGuest !== GUEST_USD.new) {
      throw new SophieUsdHalfError(`post ${post.id} USD guest charge is ${beforeGuest} cents, expected ${GUEST_USD.old} or ${GUEST_USD.new}`);
    }
    if (subscriber === VIDEO_USD.old) {
      changes.push({ entity: "post", id: post.id, field: "priceCentsUsd", from: VIDEO_USD.old, to: VIDEO_USD.new });
    }
    if (guest === GUEST_USD.old) {
      changes.push({ entity: "post", id: post.id, field: "guestPriceCentsUsd", from: GUEST_USD.old, to: GUEST_USD.new });
    }
  }

  const preview = withUpdates(creator, changes);
  for (const post of livePaid) {
    const beforeSub = quoteUsd(post, creator, true).subscriberCents;
    const beforeGuest = quoteUsd(post, creator, false).amountCents;
    const nextPost = preview.posts.find((item) => item.id === post.id);
    if (!nextPost) throw new SophieUsdHalfError(`post ${post.id} disappeared while planning`);
    const afterSub = quoteUsd(nextPost, preview, true).subscriberCents;
    const afterGuest = quoteUsd(nextPost, preview, false).amountCents;
    if (afterSub !== VIDEO_USD.new) {
      throw new SophieUsdHalfError(`post ${post.id} would charge subscriber ${afterSub}, expected ${VIDEO_USD.new}`);
    }
    if ((storedUsd(post.guestPriceCentsUsd, `post ${post.id} guestPriceCentsUsd`) != null || guestDefault != null) && afterGuest !== GUEST_USD.new) {
      throw new SophieUsdHalfError(`post ${post.id} would charge guest ${afterGuest}, expected ${GUEST_USD.new}`);
    }
    const columnSub = changes.some((change) => change.entity === "post" && change.id === post.id && change.field === "priceCentsUsd");
    const columnGuest = changes.some((change) => change.entity === "post" && change.id === post.id && change.field === "guestPriceCentsUsd");
    if ((!columnSub && beforeSub !== afterSub) || (!columnGuest && beforeGuest !== afterGuest)) {
      const kind = post.media.some((item) => item.kind === "VIDEO") ? "video" : "paid post";
      notes.push(
        `${kind} ${post.id} inherits creator USD defaults: subscriber ${beforeSub} -> ${afterSub}, guest ${beforeGuest} -> ${afterGuest}`,
      );
    }
  }

  const deletedOld = creator.posts.filter((post) => {
    if (post.deletedAt == null || !PAID_VISIBILITY.has(post.visibility)) return false;
    return post.priceCentsUsd === VIDEO_USD.old || post.guestPriceCentsUsd === GUEST_USD.old;
  });
  if (deletedOld.length) {
    notes.push(`${deletedOld.length} deleted paid post(s) still have the previous USD price and were left unchanged`);
  }

  if (creator.contentPacks.length === 0) {
    notes.push("no packs; nothing to change");
  }
  for (const pack of creator.contentPacks) {
    if (pack.priceCentsUsd === 0 && !pack.active) {
      notes.push(`inactive pack ${pack.id} has no USD price and was left unchanged`);
      continue;
    }
    if (pack.priceCentsUsd !== PACK_USD.old && pack.priceCentsUsd !== PACK_USD.new) {
      throw new SophieUsdHalfError(`pack ${pack.id} priceCentsUsd is ${pack.priceCentsUsd}, expected ${PACK_USD.old} or ${PACK_USD.new}`);
    }
    if (pack.priceCentsUsd === PACK_USD.old) {
      changes.push({ entity: "pack", id: pack.id, field: "priceCentsUsd", from: PACK_USD.old, to: PACK_USD.new });
    }
  }

  const now = new Date();
  for (const promotion of creator.promotions) {
    if (promotion.active && promotion.startsAt <= now && now <= promotion.endsAt) {
      notes.push(
        `active promotion ${promotion.id} (${promotion.name}, ${promotion.discountPercent}%) is not modified; checkout stacks it on the plan price`,
      );
    }
  }

  changes.sort((left, right) => {
    const order = { plan: 0, creator: 1, post: 2, pack: 3 };
    return order[left.entity] - order[right.entity] || (left.durationMonths ?? 0) - (right.durationMonths ?? 0) || left.id.localeCompare(right.id) || left.field.localeCompare(right.field);
  });
  return { multiMonth, changes, notes };
}

async function loadCreator(db: PrismaClient, username: string) {
  const profile = await db.profile.findUnique({ where: { username }, select: { username: true, userId: true } });
  if (!profile) throw new SophieUsdHalfError(`Creator not found: ${username}`);
  const creator = await db.creator.findUnique({
    where: { userId: profile.userId },
    include: {
      plans: { orderBy: [{ durationMonths: "asc" }, { id: "asc" }] },
      posts: { include: { media: { select: { kind: true } } } },
      contentPacks: { orderBy: { id: "asc" } },
      promotions: true,
    },
  });
  if (!creator) throw new SophieUsdHalfError(`Creator not found: ${username}`);
  return { username: profile.username, creator };
}

async function writeChange(tx: Writer, creatorId: string, change: SophieChange) {
  const mismatch = `${change.entity} ${change.id} ${change.field} changed before it could be updated`;
  if (change.entity === "creator" && change.id === creatorId && change.field === "defaultVideoPriceCentsUsd") {
    const result = await tx.creator.updateMany({
      where: { id: creatorId, defaultVideoPriceCentsUsd: change.from },
      data: { defaultVideoPriceCentsUsd: change.to },
    });
    if (result.count !== 1) throw new SophieUsdHalfError(mismatch);
    return;
  }
  if (change.entity === "creator" && change.id === creatorId && change.field === "guestVideoPriceCentsUsd") {
    const result = await tx.creator.updateMany({
      where: { id: creatorId, guestVideoPriceCentsUsd: change.from },
      data: { guestVideoPriceCentsUsd: change.to },
    });
    if (result.count !== 1) throw new SophieUsdHalfError(mismatch);
    return;
  }
  if (change.entity === "plan" && change.field === "priceCentsUsd") {
    const result = await tx.plan.updateMany({
      where: { id: change.id, creatorId, priceCentsUsd: change.from },
      data: { priceCentsUsd: change.to },
    });
    if (result.count !== 1) throw new SophieUsdHalfError(mismatch);
    return;
  }
  if (change.entity === "post" && change.field === "priceCentsUsd") {
    const result = await tx.post.updateMany({
      where: { id: change.id, creatorId, priceCentsUsd: change.from },
      data: { priceCentsUsd: change.to },
    });
    if (result.count !== 1) throw new SophieUsdHalfError(mismatch);
    return;
  }
  if (change.entity === "post" && change.field === "guestPriceCentsUsd") {
    const result = await tx.post.updateMany({
      where: { id: change.id, creatorId, guestPriceCentsUsd: change.from },
      data: { guestPriceCentsUsd: change.to },
    });
    if (result.count !== 1) throw new SophieUsdHalfError(mismatch);
    return;
  }
  if (change.entity === "pack" && change.field === "priceCentsUsd") {
    const result = await tx.contentPack.updateMany({
      where: { id: change.id, creatorId, priceCentsUsd: change.from },
      data: { priceCentsUsd: change.to },
    });
    if (result.count !== 1) throw new SophieUsdHalfError(mismatch);
    return;
  }
  throw new SophieUsdHalfError(`unsupported change ${change.entity}.${change.field}`);
}

function snapshotPathFor(explicit: string | undefined) {
  if (explicit) return path.resolve(explicit);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.resolve(`sophie-usd-half-${stamp}.json`);
}

export async function runSophieUsdHalf(
  db: PrismaClient,
  options: { username?: string; apply: boolean; snapshotPath?: string },
): Promise<SophieUsdReport> {
  const username = options.username ?? SOPHIE_USERNAME;
  const loaded = await loadCreator(db, username);
  const planned = planUpdates(loaded.creator);
  const report: SophieUsdReport = {
    username,
    creatorId: loaded.creator.id,
    mode: options.apply ? "apply" : "dry-run",
    multiMonth: planned.multiMonth,
    changes: planned.changes,
    notes: planned.notes,
  };
  if (!options.apply || planned.changes.length === 0) return report;

  const snapshot: SophieUsdSnapshot = {
    version: 1,
    creatorUsername: username,
    creatorId: loaded.creator.id,
    multiMonth: planned.multiMonth,
    createdAt: new Date().toISOString(),
    changes: planned.changes,
  };
  const file = snapshotPathFor(options.snapshotPath);
  await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx" });
  try {
    await db.$transaction(async (tx) => {
      for (const change of planned.changes) await writeChange(tx, loaded.creator.id, change);
    });
  } catch (error) {
    await unlink(file).catch(() => undefined);
    throw error;
  }
  report.snapshotPath = file;
  return report;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pairOk(change: SophieChange) {
  if (!Number.isInteger(change.from) || !Number.isInteger(change.to) || change.from === change.to) return false;
  if (change.entity === "creator" && change.field === "defaultVideoPriceCentsUsd") {
    return change.from === VIDEO_USD.old && change.to === VIDEO_USD.new;
  }
  if (change.entity === "creator" && change.field === "guestVideoPriceCentsUsd") {
    return change.from === GUEST_USD.old && change.to === GUEST_USD.new;
  }
  if (change.entity === "post" && change.field === "priceCentsUsd") return change.from === VIDEO_USD.old && change.to === VIDEO_USD.new;
  if (change.entity === "post" && change.field === "guestPriceCentsUsd") return change.from === GUEST_USD.old && change.to === GUEST_USD.new;
  if (change.entity === "pack" && change.field === "priceCentsUsd") return change.from === PACK_USD.old && change.to === PACK_USD.new;
  if (change.entity === "plan" && change.field === "priceCentsUsd" && change.durationMonths && isTerm(change.durationMonths)) {
    const months = change.durationMonths;
    const derived = change.from === MONTHLY_USD.old * months && change.to === MONTHLY_USD.new * months;
    const stored = change.from === TERM_CHARGES[months].old && change.to === TERM_CHARGES[months].new;
    return derived || stored;
  }
  return false;
}

function readSnapshot(raw: string, username: string): SophieUsdSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SophieUsdHalfError("snapshot is not JSON");
  }
  if (!isRecord(parsed) || parsed.version !== 1 || parsed.creatorUsername !== username) {
    throw new SophieUsdHalfError(`snapshot is not a version 1 ${username} USD price snapshot`);
  }
  if (typeof parsed.creatorId !== "string" || !parsed.creatorId) throw new SophieUsdHalfError("snapshot is missing creatorId");
  if (parsed.multiMonth !== "derived" && parsed.multiMonth !== "stored") throw new SophieUsdHalfError("snapshot multiMonth is invalid");
  if (!Array.isArray(parsed.changes) || parsed.changes.length === 0) throw new SophieUsdHalfError("snapshot has no changes");
  const seen = new Set<string>();
  const changes: SophieChange[] = [];
  for (const item of parsed.changes) {
    if (!isRecord(item)) throw new SophieUsdHalfError("snapshot change is invalid");
    const change: SophieChange = {
      entity: item.entity as SophieChange["entity"],
      id: typeof item.id === "string" ? item.id : "",
      field: item.field as UsdField,
      from: item.from as number,
      to: item.to as number,
      ...(isTerm(item.durationMonths as number) ? { durationMonths: item.durationMonths as Term } : {}),
      ...(typeof item.discountPercent === "number" ? { discountPercent: item.discountPercent } : {}),
      ...(typeof item.derivedChargeFrom === "number" ? { derivedChargeFrom: item.derivedChargeFrom } : {}),
      ...(typeof item.derivedChargeTo === "number" ? { derivedChargeTo: item.derivedChargeTo } : {}),
    };
    if (!change.id || !pairOk(change)) throw new SophieUsdHalfError("snapshot change is not an expected USD pair");
    const key = `${change.entity}:${change.id}:${change.field}`;
    if (seen.has(key)) throw new SophieUsdHalfError(`snapshot repeats ${key}`);
    seen.add(key);
    changes.push(change);
  }
  return {
    version: 1,
    creatorUsername: username,
    creatorId: parsed.creatorId,
    multiMonth: parsed.multiMonth,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    changes,
  };
}

async function currentCents(tx: Writer, creatorId: string, change: SophieChange) {
  if (change.entity === "creator") {
    const row = await tx.creator.findFirst({
      where: { id: creatorId },
      select: { defaultVideoPriceCentsUsd: true, guestVideoPriceCentsUsd: true },
    });
    if (!row) throw new SophieUsdHalfError("creator row is missing");
    return change.field === "defaultVideoPriceCentsUsd" ? row.defaultVideoPriceCentsUsd : row.guestVideoPriceCentsUsd;
  }
  if (change.entity === "plan") {
    const row = await tx.plan.findFirst({ where: { id: change.id, creatorId }, select: { priceCentsUsd: true } });
    if (!row) throw new SophieUsdHalfError(`plan ${change.id} is not owned by this creator`);
    return row.priceCentsUsd;
  }
  if (change.entity === "post") {
    const row = await tx.post.findFirst({
      where: { id: change.id, creatorId },
      select: { priceCentsUsd: true, guestPriceCentsUsd: true },
    });
    if (!row) throw new SophieUsdHalfError(`post ${change.id} is not owned by this creator`);
    return change.field === "priceCentsUsd" ? row.priceCentsUsd : row.guestPriceCentsUsd;
  }
  const row = await tx.contentPack.findFirst({ where: { id: change.id, creatorId }, select: { priceCentsUsd: true } });
  if (!row) throw new SophieUsdHalfError(`pack ${change.id} is not owned by this creator`);
  return row.priceCentsUsd;
}

export async function rollbackSophieUsdHalf(
  db: PrismaClient,
  snapshotFile: string,
  options?: { username?: string },
): Promise<SophieUsdReport> {
  const username = options?.username ?? SOPHIE_USERNAME;
  const raw = await readFile(snapshotFile, "utf8");
  const snapshot = readSnapshot(raw, username);
  const loaded = await loadCreator(db, username);
  if (loaded.creator.id !== snapshot.creatorId) {
    throw new SophieUsdHalfError("snapshot creatorId does not match the creator");
  }
  const restored: SophieChange[] = [];
  await db.$transaction(async (tx) => {
    for (const change of snapshot.changes) {
      const current = await currentCents(tx, loaded.creator.id, change);
      if (current === change.from) continue;
      if (current !== change.to) {
        throw new SophieUsdHalfError(
          `${change.entity} ${change.id} ${change.field} is ${current}, expected ${change.to} or ${change.from}`,
        );
      }
      await writeChange(tx, loaded.creator.id, { ...change, from: change.to, to: change.from });
      restored.push({
        ...change,
        from: change.to,
        to: change.from,
        ...(change.derivedChargeFrom != null && change.derivedChargeTo != null
          ? { derivedChargeFrom: change.derivedChargeTo, derivedChargeTo: change.derivedChargeFrom }
          : {}),
      });
    }
  });
  return {
    username,
    creatorId: loaded.creator.id,
    mode: "rollback",
    multiMonth: snapshot.multiMonth,
    changes: restored,
    notes: [],
  };
}

export function parseSophieArgs(argv: string[]) {
  let apply = false;
  let dryRun = false;
  let rollback: string | undefined;
  let snapshot: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--rollback") {
      rollback = argv[index + 1];
      index += 1;
      if (!rollback || rollback.startsWith("--")) throw new SophieUsdHalfError("--rollback needs a snapshot json path");
    } else if (arg === "--snapshot") {
      snapshot = argv[index + 1];
      index += 1;
      if (!snapshot || snapshot.startsWith("--")) throw new SophieUsdHalfError("--snapshot needs a file path");
    } else {
      throw new SophieUsdHalfError(`unknown argument: ${arg}`);
    }
  }
  if (apply && dryRun) throw new SophieUsdHalfError("pass either --apply or --dry-run");
  if (rollback && (apply || dryRun || snapshot)) {
    throw new SophieUsdHalfError("--rollback does not take --apply, --dry-run, or --snapshot");
  }
  if (snapshot && !apply) throw new SophieUsdHalfError("--snapshot is only used with --apply");
  if (rollback) return { mode: "rollback" as const, snapshotPath: rollback };
  return { mode: apply ? ("apply" as const) : ("dry-run" as const), snapshotPath: snapshot };
}

export function formatSophieChange(change: SophieChange) {
  const term = change.durationMonths ? ` (${change.durationMonths} month, discount ${change.discountPercent ?? 0}%)` : "";
  const derived =
    change.derivedChargeFrom != null && change.derivedChargeTo != null
      ? ` derived charge ${change.derivedChargeFrom} -> ${change.derivedChargeTo}`
      : "";
  return `${change.entity} ${change.id} ${change.field} ${change.from} -> ${change.to}${term}${derived}`;
}

function printReport(report: SophieUsdReport) {
  const pricing =
    report.multiMonth === "derived"
      ? "multi-month USD charges are derived from priceCentsUsd × (1 - discountPercent/100); only the stored bases change"
      : "multi-month USD charges are stored on priceCentsUsd with discountPercent 0";
  process.stdout.write(`${pricing}\n`);
  for (const note of report.notes) process.stdout.write(`note: ${note}\n`);
  if (report.changes.length === 0) {
    process.stdout.write(`${report.mode}: ${report.username} USD prices already match this direction; nothing to change\n`);
    return;
  }
  for (const change of report.changes) process.stdout.write(`${report.mode}: ${formatSophieChange(change)}\n`);
  const snapshot = report.snapshotPath ? `; snapshot ${report.snapshotPath}` : "";
  process.stdout.write(`${report.mode}: ${report.changes.length} USD field(s)${snapshot}\n`);
  process.stdout.write("unchanged: BRL price columns, discountPercent, Stripe price ids, and payment history\n");
}

async function main() {
  const parsed = parseSophieArgs(process.argv.slice(2));
  const db = new PrismaClient();
  try {
    const report =
      parsed.mode === "rollback"
        ? await rollbackSophieUsdHalf(db, parsed.snapshotPath)
        : await runSophieUsdHalf(db, { apply: parsed.mode === "apply", snapshotPath: parsed.snapshotPath });
    printReport(report);
  } finally {
    await db.$disconnect();
  }
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("sophie-usd-half.ts") || entry.endsWith("sophie-usd-half.js")) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "sophie USD price update failed"}\n`);
    process.exitCode = 1;
  });
}

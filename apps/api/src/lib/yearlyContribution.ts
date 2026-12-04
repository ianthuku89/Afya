import type { Prisma } from '@prisma/client';

// ── Annual target ────────────────────────────────────────────────────────────
// ASSUMPTION: KES 30 per day for every day of the year (10,950; 10,980 in a leap year).
// Change DAILY_RATE / annualTargetFor() if the real target is different.
export const DAILY_RATE = 30;

export function daysInYear(year: number): number {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 366 : 365;
}

export function annualTargetFor(year: number): number {
    return DAILY_RATE * daysInYear(year);
}

// Current calendar year in Kenya time, so the 31 Dec / 1 Jan boundary is correct.
export function nairobiYear(date: Date = new Date()): number {
    return Number(
        new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', year: 'numeric' }).format(date),
    );
}

export type YearAllocation = { year: number; amount: number };

export type Carryover = { amount: number; fromYear: number; toYear: number };

// Pure function (easy to unit test).
// Fills `startYear` up to its target, then spills the rest into the following years,
// each up to its own target. `paid` maps year -> amount already credited.
export function allocateAcrossYears(
    amount: number,
    startYear: number,
    paid: Map<number, number>,
): YearAllocation[] {
    const result: YearAllocation[] = [];
    let remaining = amount;
    const MAX_YEARS = 10;

    for (let i = 0; i < MAX_YEARS && remaining > 0; i++) {
        const year = startYear + i;
        const isLast = i === MAX_YEARS - 1;
        const room = Math.max(0, annualTargetFor(year) - (paid.get(year) ?? 0));
        const put = isLast ? remaining : Math.min(remaining, room);
        if (put > 0) {
            result.push({ year, amount: put });
            remaining -= put;
        }
    }
    return result;
}

// Credits a confirmed payment to the right year(s) and returns the carry-over, if any.
// MUST run inside the same prisma.$transaction that marks the payment as processed,
// so a retried Daraja callback can never credit the same receipt twice.
export async function recordContribution(
    tx: Prisma.TransactionClient,
    userId: string,
    amount: number,
    now: Date = new Date(),
): Promise<{ allocations: YearAllocation[]; carryover: Carryover | null }> {
    const startYear = nairobiYear(now);

    const rows = await tx.yearlyContribution.findMany({
        where: { userId, year: { gte: startYear } },
    });
    const paid = new Map<number, number>(rows.map((r) => [r.year, Number(r.amount)]));

    const allocations = allocateAcrossYears(amount, startYear, paid);

    for (const a of allocations) {
        await tx.yearlyContribution.upsert({
            where: { userId_year: { userId, year: a.year } },
            create: { userId, year: a.year, amount: a.amount },
            update: { amount: { increment: a.amount } },
        });
    }

    const later = allocations.filter((a) => a.year > startYear);
    const carriedTotal = later.reduce((sum, a) => sum + a.amount, 0);
    const carryover: Carryover | null =
        carriedTotal > 0 ? { amount: carriedTotal, fromYear: startYear, toYear: later[0].year } : null;

    return { allocations, carryover };
}
import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { authenticate, authorize } from '../middleware/auth.js';
import { UserRole } from '@afyaToken/types';
import { logger } from '../lib/logger.js';
import { checkShaEligibility, resolveIdentifier } from '../lib/shaEligibility.js';
import crypto from 'crypto';

export const coverageRouter = Router();

coverageRouter.use(authenticate);

// ── QR CODE PAYLOAD STRUCTURE ────────────────────────────────────────────────
// The QR code contains a signed, time-limited coverage proof.
// Facility scans this → calls /verify → backend does a LIVE lookup
// (local DB + SHA registry) using identifiers from the DB, not QR claims.
// Privacy: QR contains ONLY identifiers, coverage status, tier and a signature.
//          It does NOT contain: registry details, contribution history, balance.
interface CoverageQRPayload {
    patientShaId: string;            // SHA member ID (e.g., SHA-KE-2024-8821)
    patientCrNumber: string | null;  // Client Registry ID, if known
    coverageActive: boolean;
    tier: string;
    issuedAt: number;                // Unix timestamp
    expiresAt: number;               // Valid for 5 minutes
    verificationToken: string;       // HMAC signature over ALL fields above
}

// ── SIGNING ──────────────────────────────────────────────────────────────────
function getHmacSecret(): string {
    const secret = process.env.COVERAGE_HMAC_SECRET;
    if (secret) return secret;
    if (process.env.NODE_ENV === 'production') {
        throw new Error('COVERAGE_HMAC_SECRET must be set in production');
    }
    return process.env.JWT_SECRET || 'afya-coverage-dev-secret'; // dev only
}

// Signs every field including expiresAt, so expiry cannot be tampered with.
function signPayload(p: Omit<CoverageQRPayload, 'verificationToken'>): string {
    const data = [
        p.patientShaId,
        p.patientCrNumber ?? '',
        p.coverageActive,
        p.tier,
        p.issuedAt,
        p.expiresAt,
    ].join('|');
    return crypto.createHmac('sha256', getHmacSecret()).update(data).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// ── GET /api/v1/coverage/qr ──────────────────────────────────────────────────
// Generate a time-limited QR code payload for the patient to present at facility
// Privacy: Only identifiers, coverage status and tier are exposed — NO financial data
coverageRouter.get('/qr', async (req, res, next) => {
    try {
        const userId = req.user!.userId;

        const [user, wallet, afyaScore] = await Promise.all([
            prisma.user.findUnique({ where: { id: userId }, select: { shaId: true, crNumber: true, fullName: true } }),
            prisma.wallet.findUnique({ where: { userId }, select: { balanceAfya: true, lockedAfya: true, coverageStatus: true } }),
            prisma.afyaScore.findUnique({ where: { userId }, select: { tier: true, streakDays: true, score: true } }),
        ]);

        if (!user || !wallet) {
            return res.status(404).json({ success: false, error: 'User or wallet not found' });
        }

        // Consider locked tokens as part of coverage-proof balance
        const totalCoverageTokens = Number(wallet.balanceAfya) + Number((wallet as any).lockedAfya || 0);
        const isActive = wallet.coverageStatus === 'ACTIVE' && totalCoverageTokens >= 10;
        const tier = afyaScore?.tier || 'BRONZE';
        const now = Math.floor(Date.now() / 1000);
        const expiresAt = now + 5 * 60; // 5-minute validity

        const unsigned = {
            patientShaId: user.shaId || 'PENDING',
            patientCrNumber: user.crNumber ?? null,
            coverageActive: isActive,
            tier,
            issuedAt: now,
            expiresAt,
        };

        const qrPayload: CoverageQRPayload = {
            ...unsigned,
            verificationToken: signPayload(unsigned),
        };

        res.json({
            success: true,
            data: {
                qrPayload: JSON.stringify(qrPayload),
                qrString: Buffer.from(JSON.stringify(qrPayload)).toString('base64'),
                expiresIn: 300, // 5 minutes
                patientName: user.fullName, // Shown on patient's own screen only
                coverageActive: isActive,
                tier,
                tierLabel: tier.charAt(0) + tier.slice(1).toLowerCase(),
                score: afyaScore?.score || 0,
                streakDays: afyaScore?.streakDays || 0,
            },
        });
    } catch (err) {
        next(err);
    }
});

// ── POST /api/v1/coverage/verify ─────────────────────────────────────────────
// Facility scans patient QR → calls this to verify coverage on backend.
// Runs: signature + expiry check → local live check → SHA registry eligibility.
// Privacy: Response contains ONLY coverage status, tier, scheme names and
//          consent flags. Does NOT contain: balance, contributions, financials.
coverageRouter.post('/verify', authorize(UserRole.FACILITY, UserRole.SHA_ADMIN, UserRole.SUPER_ADMIN), async (req, res, next) => {
    try {
        const { qrPayload } = req.body;

        if (!qrPayload) {
            return res.status(400).json({ success: false, error: 'QR payload required' });
        }

        let parsed: CoverageQRPayload;
        try {
            const decoded = typeof qrPayload === 'string' && qrPayload.startsWith('{')
                ? qrPayload
                : Buffer.from(qrPayload, 'base64').toString('utf-8');
            parsed = JSON.parse(decoded);
        } catch {
            return res.status(400).json({ success: false, error: 'Invalid QR code format' });
        }

        // Check expiry
        const now = Math.floor(Date.now() / 1000);
        if (typeof parsed.expiresAt !== 'number' || now > parsed.expiresAt) {
            return res.status(400).json({ success: false, error: 'QR code expired. Patient must generate a new one.' });
        }

        // Verify HMAC signature (tamper detection, covers expiresAt too)
        const { verificationToken, ...unsigned } = parsed;
        let expectedToken: string;
        try {
            expectedToken = signPayload(unsigned);
        } catch (e) {
            logger.error('Coverage signing misconfigured', e);
            return res.status(500).json({ success: false, error: 'Verification temporarily unavailable' });
        }
        if (!verificationToken || !safeEqual(verificationToken, expectedToken)) {
            return res.status(400).json({ success: false, error: 'QR code verification failed — possible tampering' });
        }

        // Live verification against database (fresh data, not just QR claims)
        const patient = await prisma.user.findUnique({
            where: { shaId: parsed.patientShaId },
            select: {
                id: true,
                fullName: true,
                crNumber: true,
                nationalId: true,
                wallet: { select: { coverageStatus: true, balanceAfya: true, lockedAfya: true, coverTypes: true } },
                afyaScore: { select: { tier: true, streakDays: true } },
            },
        });

        if (!patient || !patient.wallet) {
            return res.status(404).json({ success: false, error: 'Patient not found in SHIF registry' });
        }

        const liveCoverageTokens = Number(patient.wallet.balanceAfya) + Number((patient.wallet as any).lockedAfya || 0);
        const liveCoverageActive = patient.wallet.coverageStatus === 'ACTIVE' && liveCoverageTokens >= 10;
        const liveTier = patient.afyaScore?.tier || 'BRONZE';

        // Determine tier-specific covered services
        const coveredServices = getCoveredServices(liveTier);

        // Scanning facility (needed for the SHA call header and the audit record)
        const facilityUser = await prisma.user.findUnique({
            where: { id: req.user!.userId },
            select: { Facility: { select: { id: true, mflCode: true } } },
        });

        // Live SHA registry check using identifiers from OUR database, not the QR.
        // Never fails the whole request: if SHA is down the facility still gets local coverage.
        const identifier = resolveIdentifier(patient);
        const sha = identifier
            ? await checkShaEligibility(identifier, facilityUser?.Facility?.mflCode)
            : null;

        // Learn the CR ID once so future checks use DHA's preferred identifier
        if (!patient.crNumber && sha?.crNumber && !sha.mock) {
            prisma.user.update({ where: { id: patient.id }, data: { crNumber: sha.crNumber } })
                .catch(e => logger.warn('Failed to persist crNumber', e));
        }

        // Record the verification event
        if (facilityUser?.Facility) {
            await prisma.coverageVerification.create({
                data: {
                    patientId: patient.id,
                    facilityId: facilityUser.Facility.id,
                    coverageTier: liveTier as any,
                    coverageActive: liveCoverageActive,
                    streakDaysAtVisit: patient.afyaScore?.streakDays || 0,
                    qrPayload: typeof qrPayload === 'string' ? qrPayload.substring(0, 500) : undefined,
                },
            });
        }

        const message = sha?.state === 'DECEASED'
            ? '⛔ Patient is recorded as deceased. Do not proceed.'
            : liveCoverageActive
                ? `✅ Patient has active SHIF coverage (${liveTier} tier)`
                : '❌ Patient coverage is NOT active. Please advise patient to contribute.';

        // Privacy-preserving response — facility sees ONLY:
        // - Coverage active/inactive, tier, covered service types
        // - SHA registry eligibility, scheme names, consent flags
        // - Patient name (for identity confirmation)
        res.json({
            success: true,
            data: {
                coverageActive: liveCoverageActive,
                tier: liveTier,
                tierLabel: liveTier.charAt(0) + liveTier.slice(1).toLowerCase(),
                patientName: sha?.fullName || patient.fullName,
                coveredServices,
                coverTypes: patient.wallet.coverTypes,
                sha: sha && {
                    state: sha.state, // ELIGIBLE | NOT_ELIGIBLE | DECEASED | NOT_FOUND | UNAVAILABLE
                    eligible: sha.eligible,
                    schemes: sha.schemes,
                    isPomsf: sha.isPomsf,
                    biometricsEnforced: sha.biometricsEnforced, // consent step at facility
                    otpAllowed: sha.otpAllowed,
                    message: sha.message,
                    mock: sha.mock,
                    checkedAt: sha.checkedAt,
                },
                message,
            },
        });

        logger.info(
            `Coverage verified: patient=${parsed.patientShaId} active=${liveCoverageActive} tier=${liveTier} sha=${sha?.state ?? 'NO_IDENTIFIER'}`,
        );
    } catch (err) {
        next(err);
    }
});

// ── GET /api/v1/coverage/eligibility ─────────────────────────────────────────
// Patient-initiated "Check eligibility" — queries the SHA registry for the
// signed-in user's own status.
coverageRouter.get('/eligibility', async (req, res, next) => {
    try {
        const userId = req.user!.userId;

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { crNumber: true, nationalId: true },
        });

        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        const identifier = resolveIdentifier(user);
        if (!identifier) {
            return res.json({
                success: true,
                data: {
                    state: 'NO_IDENTIFIER',
                    eligible: false,
                    schemes: [],
                    isPomsf: false,
                    mock: false,
                    message: 'Add your National ID or SHA number to check eligibility.',
                    checkedAt: new Date().toISOString(),
                },
            });
        }

        const result = await checkShaEligibility(identifier); // uses SHA_DEFAULT_FACILITY_CODE

        // Learn the CR ID once so future checks use DHA's preferred identifier
        if (!user.crNumber && result.crNumber && !result.mock) {
            prisma.user.update({ where: { id: userId }, data: { crNumber: result.crNumber } })
                .catch(e => logger.warn('Failed to persist crNumber', e));
        }

        // Patient view: strip facility-only consent flags
        const { biometricsEnforced, otpAllowed, ...view } = result;
        res.json({ success: true, data: view });
    } catch (err) {
        next(err);
    }
});

// ── GET /api/v1/coverage/status ──────────────────────────────────────────────
// Patient's own coverage status view (full details for the patient themselves)
coverageRouter.get('/status', async (req, res, next) => {
    try {
        const userId = req.user!.userId;

        const [wallet, afyaScore, recentVerifications] = await Promise.all([
            prisma.wallet.findUnique({
                where: { userId },
                select: { balanceAfya: true, lockedAfya: true, coverageStatus: true, coverTypes: true, earnedMatchAfya: true },
            }),
            prisma.afyaScore.findUnique({
                where: { userId },
                select: { score: true, tier: true, streakDays: true, longestStreak: true, totalContributions: true },
            }),
            prisma.coverageVerification.findMany({
                where: { patientId: userId },
                orderBy: { verifiedAt: 'desc' },
                take: 10,
                include: {
                    facility: { select: { name: true, mflCode: true } },
                },
            }),
        ]);

        if (!wallet) {
            return res.status(404).json({ success: false, error: 'Wallet not found' });
        }

        const tier = afyaScore?.tier || 'BRONZE';
        const coveredServices = getCoveredServices(tier);

        // Calculate days until coverage lapses (based on streak)
        const daysUntilLapse = Math.max(0, 30 - (afyaScore?.streakDays || 0) > 0 ? 0 : 30);

        res.json({
            success: true,
            data: {
                coverageActive: wallet.coverageStatus === 'ACTIVE',
                coverageStatus: wallet.coverageStatus,
                tier,
                score: afyaScore?.score || 0,
                streakDays: afyaScore?.streakDays || 0,
                longestStreak: afyaScore?.longestStreak || 0,
                totalContributions: Number(afyaScore?.totalContributions || 0),
                tokenBalance: Number(wallet.balanceAfya),
                matchEarned: Number(wallet.earnedMatchAfya),
                coverTypes: wallet.coverTypes,
                coveredServices,
                daysUntilLapse,
                recentVisits: recentVerifications.map(v => ({
                    facilityName: v.facility.name,
                    facilityCode: v.facility.mflCode,
                    coverageVerified: v.coverageActive,
                    tier: v.coverageTier,
                    date: v.verifiedAt,
                })),
            },
        });
    } catch (err) {
        next(err);
    }
});

// ── GET /api/v1/coverage/history ─────────────────────────────────────────────
// Visit history — NO payment amounts shown (privacy-preserving)
coverageRouter.get('/history', async (req, res, next) => {
    try {
        const userId = req.user!.userId;

        const verifications = await prisma.coverageVerification.findMany({
            where: { patientId: userId },
            orderBy: { verifiedAt: 'desc' },
            take: 50,
            include: {
                facility: { select: { name: true, mflCode: true, county: true } },
            },
        });

        res.json({
            success: true,
            data: verifications.map(v => ({
                id: v.id,
                facilityName: v.facility.name,
                facilityCode: v.facility.mflCode,
                county: v.facility.county,
                coverageActive: v.coverageActive,
                tier: v.coverageTier,
                date: v.verifiedAt,
                // Deliberately omitted: amounts, financial data
            })),
        });
    } catch (err) {
        next(err);
    }
});

// ── HELPER: Determine covered services by tier ───────────────────────────────
function getCoveredServices(tier: string): string[] {
    const base = ['Outpatient consultation', 'Emergency services', 'Lab tests (basic)', 'Pharmacy (essential drugs)'];

    switch (tier) {
        case 'SILVER':
            return [...base, 'Priority queuing', 'Extended outpatient', 'Lab tests (full panel)', 'Inpatient (standard ward)'];
        case 'GOLD':
            return [...base, 'Priority queuing', 'Extended outpatient', 'Lab tests (full panel)', 'Inpatient (standard ward)',
                'Dental care', 'Optical care', 'Chronic disease management', 'Specialist referrals', 'Radiology'];
        case 'PLATINUM':
            return [...base, 'Priority queuing', 'Extended outpatient', 'Lab tests (full panel)', 'Inpatient (private ward)',
                'Dental care', 'Optical care', 'Chronic disease management', 'Specialist referrals', 'Radiology',
                'Maternity premium package', 'Mental health services', 'Family cover (up to 5 dependants)', 'Surgery (elective)'];
        default: // BRONZE
            return base;
    }
}
import { logger } from './logger.js';

// ── TYPES ────────────────────────────────────────────────────────────────────
export type ShaIdType =
    | 'ClientRegistry ID'
    | 'National ID'
    | 'Birth Notification'
    | 'Birth Certificate'
    | 'Alien ID';

export interface ShaIdentifier {
    type: ShaIdType;
    number: string;
}

// Shape of GET /patients/eligibility (DHA AfyaConnect docs)
interface ShaEligibilityRaw {
    age?: number;
    dateOfBirth?: string;
    facilityBiometricsEnforced?: boolean;
    fullName?: string;
    gender?: string;
    isAlive?: boolean;
    memberCrNumber?: string;
    schemes?: Array<{ schemeName: string;[k: string]: unknown }>;
    statusCode?: string;
    statusDesc?: string;
    whitelistedForOTP?: boolean;
}

export type EligibilityState =
    | 'ELIGIBLE'
    | 'NOT_ELIGIBLE'
    | 'DECEASED'
    | 'NOT_FOUND'
    | 'UNAVAILABLE'
    | 'NO_IDENTIFIER';

export interface EligibilityResult {
    state: EligibilityState;
    eligible: boolean;
    message: string;
    fullName?: string;
    crNumber?: string;
    schemes: string[];
    isPomsf: boolean;
    biometricsEnforced?: boolean; // facility-only: consent must use biometrics
    otpAllowed?: boolean;         // facility-only: OTP fallback permitted
    mock: boolean;                // true when result came from the dev mock, not DHA
    checkedAt: string;
}

// ── IDENTIFIER RESOLUTION ────────────────────────────────────────────────────
// DHA recommends ClientRegistry ID; every other type is resolved to it internally.
export function resolveIdentifier(u: {
    crNumber?: string | null;
    nationalId?: string | null;
}): ShaIdentifier | null {
    if (u.crNumber) return { type: 'ClientRegistry ID', number: u.crNumber };
    if (u.nationalId) return { type: 'National ID', number: u.nationalId };
    return null;
}

// ── SMALL TTL CACHE ──────────────────────────────────────────────────────────
// Stops repeated taps / repeated scans from hammering the SHA API.
const cache = new Map<string, { at: number; value: EligibilityResult }>();
const TTL_MS = 60_000;

function cacheSet(key: string, value: EligibilityResult): EligibilityResult {
    cache.set(key, { at: Date.now(), value });
    return value;
}

// ── MAIN ENTRY ───────────────────────────────────────────────────────────────
export async function checkShaEligibility(
    id: ShaIdentifier,
    facilityFrCode?: string,
): Promise<EligibilityResult> {
    const key = `${id.type}:${id.number}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

    const base = process.env.SHA_API_BASE_URL;
    const token = process.env.SHA_API_TOKEN; // TODO: replace with OAuth/refresh once AfyaConnect app credentials are issued
    const checkedAt = new Date().toISOString();
    const isProd = process.env.NODE_ENV === 'production';

    // No credentials yet: mock in dev, fail closed in production.
    if (!base || !token) {
        if (isProd) {
            logger.error('SHA eligibility not configured (SHA_API_BASE_URL / SHA_API_TOKEN)');
            return unavailable(checkedAt);
        }
        logger.warn('SHA eligibility running in MOCK mode (no API credentials configured)');
        await new Promise(r => setTimeout(r, 400)); // simulate latency
        return cacheSet(key, mockResult(id, checkedAt));
    }

    const frCode = facilityFrCode || process.env.SHA_DEFAULT_FACILITY_CODE;
    const url =
        `${base}/patients/eligibility?` +
        new URLSearchParams({
            identification_number: id.number,
            identification_type: id.type,
        }).toString();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);

    try {
        const resp = await fetch(url, {
            signal: ctrl.signal,
            headers: {
                Authorization: `Bearer ${token}`,
                // Required by DHA when authenticating with a service-account token
                ...(frCode ? { 'X-Facility-Id': frCode, 'X-Facility-Id-Type': 'fr-code' } : {}),
            },
        });

        if (resp.status === 400) {
            return cacheSet(key, {
                state: 'NOT_FOUND',
                eligible: false,
                schemes: [],
                isPomsf: false,
                mock: false,
                checkedAt,
                message: 'No SHA record found for this identifier.',
            });
        }

        if (!resp.ok) {
            logger.error(`SHA eligibility HTTP ${resp.status}`);
            return unavailable(checkedAt); // failures are not cached
        }

        const raw = (await resp.json()) as ShaEligibilityRaw;
        return cacheSet(key, interpret(raw, checkedAt));
    } catch (err) {
        logger.error('SHA eligibility call failed', err);
        return unavailable(checkedAt);
    } finally {
        clearTimeout(timer);
    }
}

// ── RESPONSE INTERPRETATION ──────────────────────────────────────────────────
function interpret(raw: ShaEligibilityRaw, checkedAt: string): EligibilityResult {
    const schemes = (raw.schemes ?? []).map(s => s.schemeName);

    // POMSF has suffixed variants (e.g. POMSF-047): match as a PREFIX, never equality.
    const isPomsf = schemes.some(n => n.toUpperCase().startsWith('POMSF'));

    const base = {
        fullName: raw.fullName,
        crNumber: raw.memberCrNumber,
        schemes,
        isPomsf,
        biometricsEnforced: raw.facilityBiometricsEnforced,
        otpAllowed: raw.whitelistedForOTP,
        mock: false,
        checkedAt,
    };

    // DHA: when isAlive is false, integrators must block all subsequent transactions.
    if (raw.isAlive === false) {
        return {
            ...base,
            state: 'DECEASED',
            eligible: false,
            message: 'Patient is recorded as deceased. Do not proceed.',
        };
    }

    // TODO: confirm statusCode semantics on the "Eligibility Check" page at hie-docs.dha.go.ke.
    // Until confirmed: eligible = qualifies for at least one scheme.
    const eligible = schemes.length > 0;
    return {
        ...base,
        state: eligible ? 'ELIGIBLE' : 'NOT_ELIGIBLE',
        eligible,
        message: eligible
            ? 'SHA coverage is active.'
            : raw.statusDesc || 'Not currently eligible. Contributions may be outstanding.',
    };
}

function unavailable(checkedAt: string): EligibilityResult {
    return {
        state: 'UNAVAILABLE',
        eligible: false,
        schemes: [],
        isPomsf: false,
        mock: false,
        checkedAt,
        message: 'SHA eligibility service is temporarily unavailable. Please try again.',
    };
}

// ── DEV MOCK ─────────────────────────────────────────────────────────────────
// Deterministic by the LAST DIGIT of the identifier so you can test every UI state:
//   ends in 0 → NOT_ELIGIBLE     ends in 9 → NOT_FOUND
//   ends in 8 → DECEASED         anything else → ELIGIBLE
function mockResult(id: ShaIdentifier, checkedAt: string): EligibilityResult {
    const last = id.number.trim().slice(-1);
    const base = {
        crNumber: id.type === 'ClientRegistry ID' ? id.number : `CR-MOCK-${id.number}`,
        isPomsf: false,
        biometricsEnforced: false,
        otpAllowed: true,
        mock: true,
        checkedAt,
    };

    if (last === '9') {
        return { ...base, state: 'NOT_FOUND', eligible: false, schemes: [], message: 'No SHA record found for this identifier.' };
    }
    if (last === '8') {
        return { ...base, state: 'DECEASED', eligible: false, schemes: [], fullName: 'Mock Patient', message: 'Patient is recorded as deceased. Do not proceed.' };
    }
    if (last === '0') {
        return { ...base, state: 'NOT_ELIGIBLE', eligible: false, schemes: [], fullName: 'Mock Patient', message: 'Not currently eligible. Contributions may be outstanding.' };
    }
    return { ...base, state: 'ELIGIBLE', eligible: true, schemes: ['SHIF'], fullName: 'Mock Patient', message: 'SHA coverage is active.' };
}
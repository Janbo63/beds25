/**
 * Centralized status mapping between Beds25, Beds24, and Zoho CRM.
 * 
 * This is the SINGLE SOURCE OF TRUTH for status alignment across all three systems.
 * Every file that maps statuses MUST use these functions.
 * 
 * ┌───────────────────┬───────────────────┬─────────────────┐
 * │ Beds25 (Internal) │ Zoho CRM          │ Beds24 (Numeric)│
 * ├───────────────────┼───────────────────┼─────────────────┤
 * │ CONFIRMED         │ Confirmed         │ 1, 2, 3, 4      │
 * │ DEPOSIT_PAID      │ Deposit Paid      │ —               │
 * │ BALANCE_PENDING   │ Balance Pending   │ —               │
 * │ FULLY_PAID        │ Fully Paid        │ —               │
 * │ PAYMENT_FAILED    │ Payment Failed    │ —               │
 * │ CANCELLED         │ Cancelled         │ 0               │
 * └───────────────────┴───────────────────┴─────────────────┘
 * 
 * Rules:
 *  - ALL bookings from Beds24 (channels) or manual entry start as CONFIRMED.
 *  - Payment lifecycle (Deposit Paid → Fully Paid) is managed by Beds25 payment system.
 *  - Beds24 status 0 = Cancelled. All other Beds24 statuses (1-4) = Confirmed.
 *  - "Private" is a separate boolean field (isPrivate), NOT a status.
 *  - "Blocked" / "New" / "Request" are Beds24-only concepts — all map to CONFIRMED.
 */

/** All valid Beds25 internal statuses (matches Zoho Booking_status picklist) */
export type Beds25Status = 'CONFIRMED' | 'DEPOSIT_PAID' | 'BALANCE_PENDING' | 'FULLY_PAID' | 'PAYMENT_FAILED' | 'CANCELLED';

/**
 * Convert a Beds24 numeric status code (or string) → Beds25 internal status.
 * Only two outcomes: CONFIRMED or CANCELLED.
 * Used by: webhook handler, reconcile, sync-health check.
 */
export function beds24ToBeds25(status: string | number | undefined | null): Beds25Status {
    const str = status?.toString().toLowerCase() || '';
    if (str === '0' || str === 'cancelled') return 'CANCELLED';
    // All other Beds24 statuses (confirmed=1, new=2, request=3, blocked=4) → CONFIRMED
    return 'CONFIRMED';
}

/**
 * Payment lifecycle statuses managed by the Beds25 payment system.
 * These MUST NEVER be overwritten by Beds24 imports/webhooks/reconcile,
 * because Beds24 only understands "confirmed" or "cancelled" and would
 * destroy the payment tracking state.
 *
 * Used by: webhook handler, reconcile, beds24 sync.
 */
const PAYMENT_LIFECYCLE_STATUSES = ['DEPOSIT_PAID', 'BALANCE_PENDING', 'FULLY_PAID', 'PAYMENT_FAILED'];

export function isPaymentLifecycleStatus(status: string | undefined | null): boolean {
    return PAYMENT_LIFECYCLE_STATUSES.includes(status || '');
}

/**
 * Convert a Beds25 internal status → Zoho CRM dropdown value (title case).
 * Used by: mapBookingToZoho, sync fix handler.
 */
export function beds25ToZoho(status: string | undefined | null): string {
    const map: Record<string, string> = {
        'CONFIRMED':       'Confirmed',
        'DEPOSIT_PAID':    'Deposit Paid',
        'BALANCE_PENDING': 'Balance Pending',
        'FULLY_PAID':      'Fully Confirmed',
        'PAYMENT_FAILED':  'Payment Failed',
        'CANCELLED':       'Cancelled',
    };
    return map[status || ''] || status || 'Confirmed';
}

/**
 * Convert a Zoho CRM dropdown value → Beds25 internal status (uppercase).
 * Used by: mapZohoToBooking, sync-health comparison.
 */
export function zohoToBeds25(zohoStatus: string | undefined | null): Beds25Status {
    const map: Record<string, Beds25Status> = {
        'confirmed':       'CONFIRMED',
        'deposit paid':    'DEPOSIT_PAID',
        'balance pending': 'BALANCE_PENDING',
        'fully confirmed': 'FULLY_PAID',
        'fully paid':      'FULLY_PAID',
        'payment failed':  'PAYMENT_FAILED',
        'cancelled':       'CANCELLED',
        // Legacy values that may still exist in old records
        'new':             'CONFIRMED',
        'request':         'CONFIRMED',
        'blocked':         'CONFIRMED',
        'private':         'CONFIRMED',
    };
    return map[(zohoStatus || '').toLowerCase()] || 'CONFIRMED';
}

/**
 * Convert Beds25 internal status → Beds24 numeric code.
 * Only CANCELLED maps to 0. Everything else is 1 (confirmed).
 * Used by: updateBeds24Booking.
 */
export function beds25ToBeds24(status: string | undefined | null): number {
    if (status === 'CANCELLED') return 0;
    return 1; // All other statuses = confirmed in Beds24
}

/**
 * Check if a Beds25 status and a Zoho CRM status are operationally equivalent.
 * Prevents false positive status mismatches when Zoho has "Fully Confirmed" or "Fully Paid" 
 * while Beds25 has "CONFIRMED".
 */
export function areStatusesEquivalent(beds25Status: string | undefined | null, zohoStatus: string | undefined | null): boolean {
    if (!zohoStatus) return true;
    const b25 = (beds25Status || '').toUpperCase();
    const zoho = (zohoStatus || '').toLowerCase();

    // Active confirmed variations (Confirmed, Fully Confirmed, Fully Paid, Deposit Paid, Balance Pending)
    const activeB25 = ['CONFIRMED', 'FULLY_PAID', 'DEPOSIT_PAID', 'BALANCE_PENDING'];
    const activeZoho = ['confirmed', 'fully confirmed', 'fully paid', 'deposit paid', 'balance pending'];

    if (activeB25.includes(b25) && activeZoho.includes(zoho)) {
        return true; // Both systems agree this is an active confirmed reservation
    }

    if (b25 === 'CANCELLED' && zoho === 'cancelled') return true;

    return beds25ToZoho(b25).toLowerCase() === zoho;
}

/**
 * Map Beds24 apiSource / referer to a human-friendly channel name.
 * Used by: webhook handler, Beds24 import.
 *
 * Beds24 apiSource values: https://wiki.beds24.com/index.php/API_V2.0_apisourceids
 */
const CHANNEL_MAP: Record<string, string> = {
    // OTA Channels (names + Beds24 API v2 numeric apiSourceId codes)
    'booking': 'Booking.com',
    'booking.com': 'Booking.com',
    '19': 'Booking.com',
    'expedia': 'Expedia',
    '14': 'Expedia',
    'agoda': 'Agoda',
    '10': 'Agoda',
    'airbnb': 'Airbnb',
    '46': 'Airbnb',
    'hostelworld': 'Hostelworld',
    'tripadvisor': 'TripAdvisor',
    // Direct / Website
    'bookingpage': 'Website',
    'direct': 'Direct',
    'BEDS25_DIRECT': 'Website',
};

export function mapChannelSource(
    apiSource?: string | null,
    referer?: string | null,
    guestEmail?: string | null
): string {
    let hasBeds24Marker = false;

    // 1. Try apiSource first (when it names a specific channel, not generic 'beds24')
    const trimmedApi = apiSource?.trim() || '';
    if (trimmedApi && !trimmedApi.startsWith('[')) {
        if (trimmedApi.toLowerCase() === 'beds24') {
            hasBeds24Marker = true;
        } else {
            const mapped = CHANNEL_MAP[trimmedApi] || CHANNEL_MAP[trimmedApi.toLowerCase()];
            if (mapped) return mapped;
            const lowerApi = trimmedApi.toLowerCase();
            if (lowerApi.includes('booking')) return 'Booking.com';
            if (lowerApi.includes('expedia')) return 'Expedia';
            if (lowerApi.includes('airbnb')) return 'Airbnb';
            if (lowerApi.includes('agoda')) return 'Agoda';
        }
    } else if (trimmedApi.startsWith('[')) {
        hasBeds24Marker = true;
    }

    // 2. Try referer (may contain URL, channel name, or 'BEDS24' / '[referer]')
    const trimmedRef = referer?.trim() || '';
    if (trimmedRef) {
        if (trimmedRef.toLowerCase() === 'beds24' || trimmedRef.startsWith('[')) {
            hasBeds24Marker = true;
        } else {
            const mappedRef = CHANNEL_MAP[trimmedRef] || CHANNEL_MAP[trimmedRef.toLowerCase()];
            if (mappedRef) return mappedRef;
            const ref = trimmedRef.toLowerCase();
            if (ref.includes('booking.com') || ref === 'booking') return 'Booking.com';
            if (ref.includes('expedia')) return 'Expedia';
            if (ref.includes('airbnb')) return 'Airbnb';
            if (ref.includes('agoda')) return 'Agoda';
            if (ref.includes('alpac') || ref.includes('zagroda')) return 'Website';
            if (trimmedRef.length > 2) return trimmedRef;
        }
    }

    // 3. Check OTA relay email domains (resolves Booking.com/Airbnb when Beds24 sends referer='BEDS24')
    const email = guestEmail?.trim().toLowerCase() || '';
    if (email) {
        if (email.includes('@guest.booking.com')) return 'Booking.com';
        if (email.includes('@guest.airbnb.com')) return 'Airbnb';
        if (email.includes('expediapartnercentral.com') || email.includes('@expedia.')) return 'Expedia';
    }

    // 4. Generic Beds24 OTA/webhook import without a more specific channel marker
    if (hasBeds24Marker) return 'Beds24';

    // 5. True manual fallback (no Beds24 or channel markers provided)
    return 'Manual';
}

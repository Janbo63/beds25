import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import zohoClient from '@/lib/zoho';
import { bookingService, isExternalTenantZohoRecord, ZOHO_MODULES } from '@/lib/zoho-service';
import { addDays } from 'date-fns';
import { beds24ToBeds25, beds25ToZoho, isPaymentLifecycleStatus, mapChannelSource } from '@/lib/status-map';
import { fetchSingleBeds24Booking } from '@/lib/beds24';

export const dynamic = 'force-dynamic';

/**
 * GET: Health check + show recent webhook logs from database
 */
export async function GET(request: NextRequest) {
    const { searchParams } = new URL(request.url);
    const showLogs = searchParams.get('logs') === 'true';

    if (showLogs) {
        const logs = await prisma.webhookLog.findMany({
            where: { source: 'BEDS24', direction: 'INCOMING' },
            orderBy: { createdAt: 'desc' },
            take: 20,
        });
        return NextResponse.json({ logs });
    }

    return NextResponse.json({
        status: 'ok',
        endpoint: 'beds24-webhook',
        timestamp: new Date().toISOString(),
        hint: 'Add ?logs=true to see recent webhook logs'
    });
}

/**
 * Parse the raw body in whatever format Beds24 sends it.
 */
function parseBody(rawBody: string): Record<string, any> | null {
    try {
        const parsed = JSON.parse(rawBody);
        if (typeof parsed === 'object' && parsed !== null) return parsed;
    } catch { /* not JSON */ }

    try {
        const params = new URLSearchParams(rawBody);
        const obj: Record<string, string> = {};
        let hasKeys = false;
        params.forEach((value, key) => { obj[key] = value; hasKeys = true; });
        if (hasKeys && obj.bookId) return obj;
    } catch { /* not URL-encoded */ }

    try {
        const lines = rawBody.split('\n');
        const obj: Record<string, string> = {};
        let hasKeys = false;
        for (const line of lines) {
            const colonIdx = line.indexOf(':');
            if (colonIdx > 0) {
                obj[line.substring(0, colonIdx).trim()] = line.substring(colonIdx + 1).trim();
                hasKeys = true;
            }
        }
        if (hasKeys && obj.bookId) return obj;
    } catch { /* not key:value */ }

    try {
        const eqIdx = rawBody.indexOf('=');
        if (eqIdx > 0) {
            const parsed = JSON.parse(rawBody.substring(eqIdx + 1));
            if (typeof parsed === 'object' && parsed !== null) return parsed;
        }
    } catch { /* not wrapped JSON */ }

    return null;
}

/** Polish month names to month numbers (0-indexed) */
const POLISH_MONTHS: Record<string, number> = {
    'stycznia': 0, 'lutego': 1, 'marca': 2, 'kwietnia': 3, 'maja': 4, 'czerwca': 5,
    'lipca': 6, 'sierpnia': 7, 'września': 8, 'października': 9, 'listopada': 10, 'grudnia': 11,
    'wrzesnia': 8, 'pazdziernika': 9,
};

/** Parse date in ISO, Polish locale, or European format */
function parseFlexibleDate(dateStr: string): Date {
    if (!dateStr) throw new Error('Empty date string');

    const directParse = new Date(dateStr);
    if (!isNaN(directParse.getTime())) return directParse;

    // Polish locale: "dayName, DD monthName, YYYY"
    let cleaned = dateStr;
    const commaIdx = cleaned.indexOf(',');
    if (commaIdx > 0) cleaned = cleaned.substring(commaIdx + 1).trim();
    cleaned = cleaned.replace(/,/g, '').trim();

    const parts = cleaned.split(/\s+/);
    if (parts.length >= 3) {
        const day = parseInt(parts[0]);
        const monthStr = parts[1].toLowerCase();
        const year = parseInt(parts[2]);
        if (!isNaN(day) && !isNaN(year)) {
            let month = POLISH_MONTHS[monthStr];
            if (month === undefined) {
                for (const [name, num] of Object.entries(POLISH_MONTHS)) {
                    if (monthStr.includes(name.substring(0, 4)) || name.includes(monthStr.substring(0, 4))) {
                        month = num;
                        break;
                    }
                }
            }
            if (month !== undefined) return new Date(year, month, day);
        }
    }

    const isoMatch = dateStr.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) return new Date(parseInt(isoMatch[1]), parseInt(isoMatch[2]) - 1, parseInt(isoMatch[3]));

    const euMatch = dateStr.match(/(\d{1,2})[./](\d{1,2})[./](\d{4})/);
    if (euMatch) return new Date(parseInt(euMatch[3]), parseInt(euMatch[2]) - 1, parseInt(euMatch[1]));

    throw new Error(`Cannot parse date: "${dateStr}"`);
}

/** Parse price with currency symbols and European comma format */
function parsePrice(priceStr: string): number {
    if (!priceStr) return 0;
    let cleaned = priceStr.replace(/[^\d.,]/g, '');
    if (cleaned.includes(',')) {
        const lastComma = cleaned.lastIndexOf(',');
        const beforeComma = cleaned.substring(0, lastComma).replace(/\./g, '');
        cleaned = `${beforeComma}.${cleaned.substring(lastComma + 1)}`;
    }
    return parseFloat(cleaned) || 0;
}

/** Check if string is an unresolved template variable like [guestlastname] */
function isUnresolved(value: string): boolean {
    return /^\[.+\]$/.test(value?.trim?.() || '');
}

/**
 * Log a webhook event to the database (fire-and-forget, never throws)
 */
async function logWebhook(data: {
    direction: string;
    source: string;
    event: string;
    status: string;
    bookingId?: string | null;
    externalId?: string | null;
    roomId?: string | null;
    payload?: string | null;
    error?: string | null;
    metadata?: string | null;
}) {
    try {
        await prisma.webhookLog.create({ data });
    } catch (err: any) {
        console.error('[WebhookLog] Failed to write log:', err?.message);
    }
}

/**
 * Sync ONLY Booking_status='Cancelled' to Zoho CRM for preserved website/direct
 * bookings without overwriting Stripe, deposit, balance, guest, or channel fields.
 */
async function syncCancelledStatusToZoho(
    booking: {
        id: string;
        zohoId?: string | null;
        zohoBookingDealId?: string | null;
        externalId?: string | null;
    },
    fallbackBeds24Id: string
): Promise<void> {
    if (!process.env.ZOHO_CLIENT_ID || process.env.ZOHO_CLIENT_ID === 'dummy') {
        console.log('[Webhook] Skipping Zoho cancellation sync (CI / missing ZOHO_CLIENT_ID)');
        return;
    }

    const statusPayload = { Booking_status: beds25ToZoho('CANCELLED') };
    const candidateId = booking.zohoId || booking.zohoBookingDealId || undefined;
    let resolvedZohoId = candidateId && /^\d{15,}$/.test(candidateId) ? candidateId : undefined;
    let failedDirectId: string | undefined;

    if (resolvedZohoId) {
        try {
            await zohoClient.updateRecord(ZOHO_MODULES.BOOKINGS, resolvedZohoId, statusPayload);
            console.log(`[Webhook] Updated Zoho record ${resolvedZohoId} Booking_status='Cancelled'`);
        } catch (updateErr: unknown) {
            const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
            if (/\b(401|403|429|500|502|503|504|OAUTH_SCOPE_MISMATCH)\b/i.test(msg)) {
                console.warn(`[Webhook] Direct Zoho cancellation update aborted (${resolvedZohoId}):`, msg);
                return;
            }
            console.warn(`[Webhook] Direct Zoho cancellation update failed for ${resolvedZohoId}, trying COQL lookup:`, msg);
            failedDirectId = resolvedZohoId;
            resolvedZohoId = undefined;
        }
    }

    const cancelMatchingRows = async (rows: Array<Record<string, unknown>> | undefined, viaLabel: string) => {
        const eligible = (rows || []).filter(
            (r) => !isExternalTenantZohoRecord(r) && typeof r.id === 'string' && r.id.length > 0 && r.id !== failedDirectId
        );
        if (eligible.length > 1) {
            console.warn(`[Webhook] Multiple Zoho Bookings records (${eligible.length}) matched ${viaLabel} — cancelling all`);
        }
        for (const row of eligible) {
            const rowId = row.id as string;
            try {
                await zohoClient.updateRecord(ZOHO_MODULES.BOOKINGS, rowId, statusPayload);
                if (!resolvedZohoId) resolvedZohoId = rowId;
                console.log(`[Webhook] Found by ${viaLabel} and marked Zoho record ${rowId} Cancelled`);
            } catch (rowErr: unknown) {
                const msg = rowErr instanceof Error ? rowErr.message : String(rowErr);
                console.warn(`[Webhook] Failed updating matched Zoho record ${rowId} (${viaLabel}):`, msg);
            }
        }
    };

    if (!resolvedZohoId) {
        const rawB24Id = String(fallbackBeds24Id || booking.externalId || '').trim();
        const safeB24Id = rawB24Id && !isUnresolved(rawB24Id) ? rawB24Id.replace(/[^a-zA-Z0-9_-]/g, '') : '';
        if (safeB24Id) {
            try {
                const res = await zohoClient.searchRecords(
                    `select id, Name, Property_ID, Booking_Notes from ${ZOHO_MODULES.BOOKINGS} where Beds24ID = '${safeB24Id}' limit 0, 10`
                );
                await cancelMatchingRows(res.data, 'Beds24ID');
            } catch (searchErr: unknown) {
                const msg = searchErr instanceof Error ? searchErr.message : String(searchErr);
                console.warn('[Webhook] Zoho COQL lookup by Beds24ID failed:', msg);
            }
        }
    }

    if (!resolvedZohoId) {
        const rawB25Id = String(booking.id || '').trim();
        const safeB25Id = rawB25Id && !isUnresolved(rawB25Id) ? rawB25Id.replace(/[^a-zA-Z0-9_-]/g, '') : '';
        if (safeB25Id) {
            try {
                const res = await zohoClient.searchRecords(
                    `select id, Name, Property_ID, Booking_Notes from ${ZOHO_MODULES.BOOKINGS} where Beds25ID = '${safeB25Id}' limit 0, 10`
                );
                await cancelMatchingRows(res.data, 'Beds25ID');
            } catch (searchErr: unknown) {
                const msg = searchErr instanceof Error ? searchErr.message : String(searchErr);
                console.warn('[Webhook] Zoho COQL lookup by Beds25ID failed:', msg);
            }
        }
    }

    if (resolvedZohoId && resolvedZohoId !== booking.zohoId) {
        await prisma.booking.update({
            where: { id: booking.id },
            data: { zohoId: resolvedZohoId },
        });
    } else if (!resolvedZohoId) {
        console.warn(`[Webhook] Could not find Zoho record to mark Cancelled for booking ${booking.id}`);
    }
}

/**
 * POST: Webhook Handler for Beds24 Auto Actions
 */
export async function POST(request: NextRequest) {
    const contentType = request.headers.get('content-type');
    let rawBody = '';

    try {
        rawBody = await request.text();
        console.log(`[Webhook] Content-Type: ${contentType}`);
        console.log(`[Webhook] Raw body (${rawBody.length} chars): ${rawBody.substring(0, 500)}`);

        const payload = parseBody(rawBody);

        if (!payload) {
            await logWebhook({
                direction: 'INCOMING', source: 'BEDS24', event: 'PARSE_FAILED', status: 'ERROR',
                payload: rawBody.substring(0, 2000),
                error: 'Could not parse body in any known format'
            });
            return NextResponse.json({ error: 'Could not parse body' }, { status: 400 });
        }

        const {
            bookId, roomId, status, firstNight, lastNight,
            guestFirstName, guestLastName, guestEmail,
            numAdult, numChild, price, referer, apiSource
        } = payload;

        if (!bookId || !roomId) {
            await logWebhook({
                direction: 'INCOMING', source: 'BEDS24', event: 'MISSING_FIELDS', status: 'ERROR',
                payload: rawBody.substring(0, 2000),
                error: `Missing required fields: bookId=${bookId}, roomId=${roomId}`
            });
            return NextResponse.json({ error: 'Missing bookId or roomId' }, { status: 400 });
        }

        // Map Status using shared utility
        const mappedStatus = beds24ToBeds25(status);

        // Parse dates
        const checkIn = parseFlexibleDate(firstNight);
        const checkOut = addDays(parseFlexibleDate(lastNight), 1);

        // Find Room
        const room = await prisma.room.findUnique({
            where: { externalId: roomId.toString() }
        });

        if (!room) {
            await logWebhook({
                direction: 'INCOMING', source: 'BEDS24', event: 'ROOM_NOT_FOUND', status: 'ERROR',
                externalId: bookId.toString(), roomId: roomId.toString(),
                payload: rawBody.substring(0, 2000),
                error: `Room with externalId=${roomId} not found in database`
            });
            return NextResponse.json({ error: `Room ${roomId} not found` }, { status: 404 });
        }

        // Check existing booking (search by Beds24 ID or Booking.com Channel Order ID)
        let existingBooking = await prisma.booking.findFirst({
            where: {
                OR: [
                    { externalId: bookId.toString() },
                    { bookingComOrderId: bookId.toString() }
                ]
            }
        });

        // Race condition guard: If not found by externalId, check for a very recent
        // booking on the same room+dates. This prevents duplicate creation when the
        // Beds24 webhook fires back before the local externalId is written.
        if (!existingBooking && checkIn && checkOut && room) {
            const recentCutoff = new Date(Date.now() - 5 * 60 * 1000); // Last 5 minutes
            existingBooking = await prisma.booking.findFirst({
                where: {
                    roomId: room.id,
                    checkIn,
                    checkOut,
                    createdAt: { gte: recentCutoff },
                    status: { notIn: ['CANCELLED'] },
                },
            });
            if (existingBooking) {
                console.log(`[Webhook] Race condition guard: found existing booking ${existingBooking.id} by room+dates match`);
                // Link the externalId now that we have it from the webhook
                await prisma.booking.update({
                    where: { id: existingBooking.id },
                    data: { externalId: bookId.toString() },
                });
            }
        }

        // Clean guest data (handle unresolved template variables)
        let firstName = isUnresolved(guestFirstName) ? '' : (guestFirstName || '');
        let lastName = isUnresolved(guestLastName) ? '' : (guestLastName || '');
        let cleanEmail = isUnresolved(guestEmail) ? '' : (guestEmail || '');
        let cleanReferer = isUnresolved(referer) ? 'BEDS24' : (referer || '');
        let cleanApiSource = isUnresolved(apiSource) ? '' : (apiSource || '');

        // Sources that should NOT be overwritten by Beds24 echo-backs
        const PRESERVED_SOURCES = ['Website', 'alpaca-site', 'WEBSITE', 'Direct', 'DIRECT'];
        const OTA_SOURCES = ['Booking.com', 'BOOKING.COM', 'Airbnb', 'AIRBNB', 'Expedia', 'EXPEDIA', 'Agoda', 'Hostelworld', 'TripAdvisor'];
        const hasWebsiteFinancials = !!(
            existingBooking?.stripeDepositId ||
            existingBooking?.stripePaymentIntentId ||
            (existingBooking?.depositAmount && existingBooking.depositAmount > 0)
        );
        const existingSourcePreserved = !!(existingBooking && (
            PRESERVED_SOURCES.includes(existingBooking.source || '') ||
            hasWebsiteFinancials ||
            (!!existingBooking.zohoBookingDealId && !OTA_SOURCES.includes(existingBooking.source || ''))
        ));

        // Fallback: if last name is missing (unresolved template), fetch from Beds24 API
        if (!lastName && bookId) {
            console.log(`[Webhook] Last name missing for booking ${bookId}, fetching from Beds24 API...`);
            try {
                const apiBooking = await fetchSingleBeds24Booking(bookId.toString());
                if (apiBooking) {
                    if (apiBooking.lastName) lastName = apiBooking.lastName;
                    if (!firstName && apiBooking.firstName) firstName = apiBooking.firstName;
                    if (!cleanEmail && apiBooking.email) cleanEmail = apiBooking.email;
                    if (!cleanApiSource && (apiBooking.apiSource || apiBooking.channel)) {
                        cleanApiSource = String(apiBooking.apiSource || apiBooking.channel);
                    }
                    if ((!cleanReferer || cleanReferer === 'BEDS24') && apiBooking.referer) {
                        cleanReferer = String(apiBooking.referer);
                    }
                    console.log(`[Webhook] API fallback recovered: firstName="${firstName}" lastName="${lastName}"`);
                }
            } catch (apiErr: unknown) {
                const msg = apiErr instanceof Error ? apiErr.message : String(apiErr);
                console.warn('[Webhook] Beds24 API fallback failed:', msg);
            }
        }

        const isOwnEchoBack = cleanApiSource === 'BEDS25_DIRECT';
        const resolvedSource = isOwnEchoBack
            ? 'Website'
            : mapChannelSource(cleanApiSource, cleanReferer, cleanEmail || existingBooking?.guestEmail);

        const guestName = `${firstName} ${lastName}`.trim() || 'Guest';

        const isPrivate = status?.toString() === '3';

        const bookingData = {
            roomId: room.id,
            roomNumber: room.number,
            guestName,
            guestEmail: cleanEmail,
            checkIn,
            checkOut,
            status: mappedStatus,
            source: resolvedSource,
            totalPrice: parsePrice(price),
            numAdults: parseInt(numAdult || '1') || 1,
            numChildren: parseInt(numChild || '0') || 0,
            externalId: bookId.toString(),
            isPrivate,
            notes: `Imported via Webhook from ${resolvedSource}`
        };

        const event = existingBooking ? 'BOOKING_UPDATE' : 'BOOKING_CREATE';

        if (existingBooking) {
            // Update directly via Prisma — bookingService.update() routes through Zoho CRM
            // which fails for webhook-created bookings that don't have Zoho IDs

            // For website bookings: only update dates, room, status, externalId
            // Do NOT overwrite guest counts, payment data, or notes — Beds24 sends
            // wrong/default values (numAdult=1, numChild=0) that destroy website data.
            const websiteSafeUpdate: Record<string, any> = {
                roomId: room.id,
                checkIn,
                checkOut,
                externalId: bookId.toString(),
                // Preserve original source for website/direct bookings echoing back from Beds24
                ...(existingSourcePreserved ? {} : { source: resolvedSource }),
            };

            // Status protection: NEVER overwrite payment lifecycle statuses from Beds24.
            // Beds24 only knows "confirmed" (1) or "cancelled" (0) — it would destroy
            // DEPOSIT_PAID, BALANCE_PENDING, FULLY_PAID, PAYMENT_FAILED tracking.
            if (isPaymentLifecycleStatus(existingBooking.status)) {
                // Only honour cancellations from the channel
                if (mappedStatus === 'CANCELLED') {
                    websiteSafeUpdate.status = 'CANCELLED';
                    console.log(`[Webhook] Cancellation received for payment-tracked booking ${existingBooking.id}`);
                } else {
                    console.log(`[Webhook] Preserving status ${existingBooking.status} — ignoring Beds24 status "${mappedStatus}"`);
                }
            } else {
                websiteSafeUpdate.status = mappedStatus;
            }

            if (existingSourcePreserved) {
                // Website/Direct booking — only update safe fields
                // Preserve: numAdults, numChildren, guestAges, notes,
                //           stripeDepositId, stripePaymentMethodId, depositAmount, balanceAmount,
                //           paymentStatus, paymentMethod, totalPrice, guestName, guestEmail
                console.log(`[Webhook] Website booking detected (${existingBooking.id}) — preserving financial & guest data`);

                // Only update guest name/email if Beds24 has better data than what we have
                if (guestName && guestName !== 'Guest' && !existingBooking.guestName) {
                    websiteSafeUpdate.guestName = guestName;
                }
                if (cleanEmail && !existingBooking.guestEmail) {
                    websiteSafeUpdate.guestEmail = cleanEmail;
                }
            } else {
                // Non-website booking (Booking.com, Airbnb, etc.) — update everything
                websiteSafeUpdate.guestName = (guestName && guestName !== 'Guest') ? guestName : (existingBooking.guestName || 'Guest');
                websiteSafeUpdate.guestEmail = cleanEmail || existingBooking.guestEmail || null;
                websiteSafeUpdate.totalPrice = parsePrice(price);
                websiteSafeUpdate.numAdults = parseInt(numAdult || '1') || 1;
                websiteSafeUpdate.numChildren = parseInt(numChild || '0') || 0;
                websiteSafeUpdate.notes = `Updated via Webhook from ${resolvedSource}`;
            }

            await prisma.booking.update({
                where: { id: existingBooking.id },
                data: websiteSafeUpdate,
            });

            // Sync update to Zoho — skip full sync for website bookings to prevent
            // mapBookingToZoho from overwriting Stripe/payment fields, except for
            // cancellations where we send a status-only update (Booking_status='Cancelled').
            if (!existingSourcePreserved) {
                try {
                    const updatedBooking = await prisma.booking.findUnique({ where: { id: existingBooking.id } });
                    await bookingService.syncToZoho(updatedBooking, room);
                } catch (zohoErr: unknown) {
                    const msg = zohoErr instanceof Error ? zohoErr.message : String(zohoErr);
                    console.warn('[Webhook] Zoho sync failed (non-fatal):', msg);
                }
            } else if (mappedStatus === 'CANCELLED') {
                try {
                    await syncCancelledStatusToZoho(existingBooking, bookId.toString());
                } catch (zohoErr: unknown) {
                    const msg = zohoErr instanceof Error ? zohoErr.message : String(zohoErr);
                    console.warn('[Webhook] Zoho cancellation sync failed (non-fatal):', msg);
                }
            } else {
                console.log(`[Webhook] Skipping Zoho sync for website booking — data already correct in Zoho`);
            }
        } else {
            // Create locally first, then sync to Zoho with full dedup logic.
            // Do NOT use bookingService.create() — it has no dedup and always creates
            // a new Zoho record, causing duplicates when webhooks race.

            // Find or create Guest record for consistent data
            let guestId: string | null = null;
            if (cleanEmail) {
                const existingGuest = await prisma.guest.findFirst({
                    where: { email: cleanEmail },
                });
                if (existingGuest) {
                    guestId = existingGuest.id;
                    // Update name if guest record has no first/last name
                    if (!existingGuest.firstName && firstName) {
                        await prisma.guest.update({
                            where: { id: existingGuest.id },
                            data: {
                                name: guestName,
                                firstName: firstName || null,
                                lastName: lastName || null,
                            },
                        });
                    }
                } else {
                    const newGuest = await prisma.guest.create({
                        data: {
                            name: guestName,
                            email: cleanEmail,
                            firstName: firstName || null,
                            lastName: lastName || null,
                        },
                    });
                    guestId = newGuest.id;
                    console.log(`[Webhook] Created Guest record: ${guestId} for ${guestName}`);
                }
            }

            const { roomNumber, ...dbData } = bookingData;
            const newBooking = await prisma.booking.create({
                data: {
                    ...dbData,
                    guestId,
                    status: mappedStatus,
                },
            });
            // syncToZoho searches by Beds24ID, Beds25ID, dates before creating
            try {
                await bookingService.syncToZoho(newBooking, room);
            } catch (zohoErr: any) {
                console.warn('[Webhook] Zoho sync for new booking failed (non-fatal):', zohoErr?.message);
            }
        }

        await logWebhook({
            direction: 'INCOMING', source: 'BEDS24', event, status: 'SUCCESS',
            externalId: bookId.toString(), roomId: room.id,
            payload: rawBody.substring(0, 2000),
            metadata: JSON.stringify({ guestName, checkIn: checkIn.toISOString(), checkOut: checkOut.toISOString(), mappedStatus, price: parsePrice(price) })
        });

        console.log(`[Webhook] Successfully ${event === 'BOOKING_CREATE' ? 'created' : 'updated'} booking`);
        return NextResponse.json({ success: true, bookId, roomId, status: mappedStatus, action: event });
    } catch (error: any) {
        await logWebhook({
            direction: 'INCOMING', source: 'BEDS24', event: 'PROCESSING_ERROR', status: 'ERROR',
            payload: rawBody.substring(0, 2000),
            error: error?.message || 'Unknown error'
        });
        console.error('[Webhook] Error:', error?.message || error);
        return NextResponse.json({ error: 'Internal Server Error', message: error?.message }, { status: 500 });
    }
}

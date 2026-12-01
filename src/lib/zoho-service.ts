/**
 * Zoho CRM Service Layer
 * 
 * This layer provides data access methods that integrate with Zoho CRM
 * and maintain a local database cache for performance.
 * 
 * Write Strategy: Zoho First, then Local DB
 * Read Strategy: Local DB (synced from Zoho)
 */

import zohoClient, { ZohoRecord } from './zoho';
import prisma from './prisma';
import { format } from 'date-fns';
import { createBeds24Booking, cancelBeds24Booking, updateBeds24Booking } from './beds24';
import { beds25ToZoho, zohoToBeds25 } from './status-map';
import { logToStef } from './stef-logger';

/**
 * Zoho Module Names - matching your CRM setup
 */
export const ZOHO_MODULES = {
    BOOKINGS: 'Bookings',
    ROOMS: 'Rooms',
    PROPERTIES: 'Properties',
    BOOKING_ADMINS: 'Booking_Admins',
    VOUCHER_CODES: 'Voucher_Codes',
};

/**
 * Multi-Tenant Guard: Returns true if a Zoho CRM record belongs to an external IzeraStay hotel
 * (e.g. Property_ID = 'IZH' or Name prefixed with [IZH]) so Zagroda's Beds25 ignores it.
 */
export function isExternalTenantZohoRecord(record: Record<string, unknown> | null | undefined): boolean {
    if (!record) return false;
    if (
        typeof record.Property_ID === 'string' &&
        !/^\d+$/.test(record.Property_ID) &&
        record.Property_ID !== 'ZAT'
    ) {
        return true;
    }
    const name = String(record.Name || record.Booking_Name || record.Property_Name || '');
    const internalName = String(record.Internal_Name || '');
    const notes = String(record.Booking_Notes || '');
    return (
        /^\[(?!ZAT\])[A-Z]{3,4}\]/.test(name) ||
        name.startsWith('IZH-') ||
        internalName.startsWith('IZH-') ||
        notes.includes('[Tenant: IZH')
    );
}

/**
 * Find or create a contact in Zoho CRM
 */
async function findOrCreateContact(guestName: string, guestEmail: string): Promise<string> {
    try {
        if (process.env.ZOHO_CLIENT_ID === 'dummy') {
            console.log('Skipping Zoho Contact Search (CI Mode)');
            return `mock-contact-id-${Date.now()}`;
        }

        // Search for existing contact by email with all required fields
        const searchQuery = `select id, Email, First_Name, Last_Name from Contacts where Email = '${guestEmail}'`;
        const searchResult = await zohoClient.searchRecords(searchQuery);

        if (searchResult.data && searchResult.data.length > 0) {
            const existingId = searchResult.data[0].id!;
            // Update name if it changed (fixes historical "Ela Ela" style bugs)
            const [fn, ...lnParts] = guestName.split(' ');
            const ln = lnParts.join(' ') || '.';
            const existingFirst = searchResult.data[0].First_Name || '';
            const existingLast = searchResult.data[0].Last_Name || '';
            if (existingFirst !== fn || existingLast !== ln) {
                try {
                    await zohoClient.updateRecord('Contacts', existingId, {
                        First_Name: fn,
                        Last_Name: ln,
                    });
                    console.log(`[ZohoService] Updated contact name: "${existingFirst} ${existingLast}" → "${fn} ${ln}"`);
                } catch (updateErr) {
                    console.warn('[ZohoService] Could not update contact name:', updateErr);
                }
            }
            return existingId;
        }

        // Create new contact if not found
        const [firstName, ...lastNameParts] = guestName.split(' ');
        const lastName = lastNameParts.join(' ') || '.';

        const contactData = {
            First_Name: firstName,
            Last_Name: lastName,
            Email: guestEmail,
        };

        if (process.env.ZOHO_CLIENT_ID === 'dummy') {
            console.log('Skipping Zoho Contact Search/Create (CI Mode)');
            return `mock-contact-id-${Date.now()}`;
        }

        const newContact = await zohoClient.createRecord('Contacts', contactData);
        return newContact.id!;
    } catch (error) {
        console.error('Error finding/creating contact:', error);
        throw error;
    }
}

/**
 * Format a Date or date string to Zoho CRM's expected DateTime format: YYYY-MM-DDTHH:mm:ss+00:00 (without milliseconds)
 */
function toZohoDateTime(date: Date | string | null | undefined): string | null {
    if (!date) return null;
    const d = new Date(date);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

/**
 * Map Prisma booking to Zoho CRM format.
 *
 * IMPORTANT: Fields that originate from the Zagroda website (Stripe, deposit,
 * balance, payment status, guest ages, NIP) are only included when they have
 * actual values. This prevents Beds24 echo-back syncs from writing null over
 * data that Zoho already holds from the original website booking.
 */
function mapBookingToZoho(booking: any, contactId?: string, roomZohoId?: string): ZohoRecord {
    const propertyCode = booking.propertyCode || 'ZAT';
    const record: ZohoRecord = {
        Name: propertyCode !== 'ZAT'
            ? `[${propertyCode}] ${booking.guestName} - ${booking.roomNumber || 'Room'}`
            : `${booking.guestName} - ${booking.roomNumber || 'Room'}`,
        // NOTE: Do NOT send string Property_ID ("ZAT") — Zoho CRM Bookings.Property_ID is a bigint field
        // and rejects 3-letter codes with HTTP 400 INVALID_DATA.
        Guest_Name: booking.guestName || 'Guest',
        Check_In: format(new Date(booking.checkIn), 'yyyy-MM-dd'),
        Check_Out: format(new Date(booking.checkOut), 'yyyy-MM-dd'),
        Total_Price: booking.totalPrice,
        Number_of_Adults: booking.numAdults,
        Number_of_Children: booking.numChildren,
        Booking_Notes: booking.notes,
        Payment_Method: booking.paymentMethod,
        Payment_Timing: booking.paymentTiming,
        Arrival_time: booking.arrivalTime,
        Bookingcom_order_ID: booking.bookingComOrderId,
        Bookingcom_Pincode: booking.bookingComPincode,
        Commission_amount: booking.commissionAmount,
        Commission_Percent: booking.commissionPercent,
        Voucher_code: booking.voucherCode,
        Discount_amount: booking.discountAmount,
        Channel: booking.source,
        Currency1: booking.currency,
        Private: booking.isPrivate,
        Booking_status: beds25ToZoho(booking.status),
        // Cross-reference IDs for Beds24 ↔ Beds25 ↔ Zoho link
        Beds24ID: booking.externalId || null,
        Beds25ID: booking.id || null,
        // --- Website-originated fields: ONLY include when present ---
        // This prevents Beds24 echo-backs from wiping data with null
        ...(booking.guestAges ? { Guest_Ages: booking.guestAges } : {}),
        ...(booking.paymentStatus ? { Payment_status: booking.paymentStatus } : {}),
        ...(booking.depositAmount ? { Deposit_Amount: booking.depositAmount } : {}),
        ...(booking.balanceAmount ? { Balance_Amount: booking.balanceAmount } : {}),
        ...(booking.stripeDepositId || booking.stripePaymentIntentId
            ? { Stripe_Deposit_ID: booking.stripeDepositId || booking.stripePaymentIntentId }
            : {}),
        ...(booking.stripePaymentMethodId ? { Stripe_Payment_Method_ID: booking.stripePaymentMethodId } : {}),
        ...(booking.stripeCustomerId ? { Stripe_Customer_ID: booking.stripeCustomerId } : {}),
        ...(booking.nipNumber ? { Nip_Number: booking.nipNumber } : {}),
    };

    // Subform: Payments breakdown for financial reconciliation in Zoho CRM
    const paymentsSubform: any[] = [];
    if (booking.depositAmount && booking.depositAmount > 0) {
        paymentsSubform.push({
            Payment_Type: 'Deposit (10%)',
            Amount: booking.depositAmount,
            Payment_Date: toZohoDateTime(booking.depositPaidAt || booking.checkIn),
            Payment_Method: (booking.stripeDepositId || booking.stripePaymentIntentId) ? 'Stripe' : (booking.paymentMethod || 'Stripe'),
            Status: 'Paid',
            Transaction_ID: booking.stripeDepositId || booking.stripePaymentIntentId || null,
        });
    }

    if (booking.balanceAmount && booking.balanceAmount > 0) {
        const isBalancePaid = !!booking.balancePaidAt || booking.paymentStatus?.toLowerCase() === 'paid' || booking.paymentStatus?.toLowerCase() === 'fully paid';
        paymentsSubform.push({
            Payment_Type: 'Balance (90%)',
            Amount: booking.balanceAmount,
            Payment_Date: toZohoDateTime(booking.balancePaidAt),
            Payment_Method: booking.stripeBalanceId ? 'Stripe' : (booking.paymentMethod || 'Stripe'),
            Status: isBalancePaid ? 'Paid' : (booking.paymentStatus?.toLowerCase() === 'failed' ? 'Failed' : 'Pending'),
            Transaction_ID: booking.stripeBalanceId || null,
        });
    } else if (!booking.depositAmount && booking.totalPrice && booking.totalPrice > 0 && (booking.stripeDepositId || booking.depositPaidAt || booking.paymentStatus === 'Paid' || booking.paymentStatus === 'Fully Paid')) {
        const isPaid = booking.paymentStatus?.toLowerCase() === 'paid' || booking.paymentStatus?.toLowerCase() === 'fully paid' || booking.status === 'CONFIRMED' || booking.status === 'FULLY_PAID';
        paymentsSubform.push({
            Payment_Type: 'Full Payment',
            Amount: booking.totalPrice,
            Payment_Date: toZohoDateTime(booking.depositPaidAt || booking.checkIn),
            Payment_Method: booking.paymentMethod || (booking.source?.toLowerCase().includes('booking') ? 'Bank Card' : 'Stripe'),
            Status: isPaid ? 'Paid' : 'Pending',
            Transaction_ID: booking.stripeDepositId || booking.stripePaymentIntentId || null,
        });
    }

    if (paymentsSubform.length > 0) {
        record.Payments = paymentsSubform;
    }

    if (contactId) {
        record.Guest = { id: contactId };
    }

    if (roomZohoId && /^\d{15,}$/.test(roomZohoId)) {
        record.Room = { id: roomZohoId };
    }

    return record;
}

/**
 * Map Zoho record to Prisma booking format
 */
function mapZohoToBooking(zohoRecord: ZohoRecord): any {
    return {
        id: zohoRecord.id,
        roomId: zohoRecord.Room?.id || '',
        roomNumber: zohoRecord.Room?.Room_Name || '',
        guestName: zohoRecord.Guest?.name || 'Unknown Guest',
        guestEmail: zohoRecord.Guest?.Email || '',
        checkIn: new Date(zohoRecord.Check_In),
        checkOut: new Date(zohoRecord.Check_Out),
        totalPrice: parseFloat(zohoRecord.Total_Price || 0),
        numAdults: parseInt(zohoRecord.Number_of_Adults || 2),
        numChildren: parseInt(zohoRecord.Number_of_Children || 0),
        guestAges: zohoRecord.Guest_Ages,
        notes: zohoRecord.Booking_Notes,
        status: zohoToBeds25(zohoRecord.Booking_status),
        source: zohoRecord.Channel || 'DIRECT',
        paymentMethod: zohoRecord.Payment_Method,
        paymentTiming: zohoRecord.Payment_Timing,
        paymentStatus: zohoRecord.Payment_status,
        bookingComOrderId: zohoRecord.Bookingcom_order_ID,
        bookingComPincode: zohoRecord.Bookingcom_Pincode,
        commissionAmount: parseFloat(zohoRecord.Commission_amount || 0),
        commissionPercent: parseFloat(zohoRecord.Commission_Percent || 0),
        voucherCode: zohoRecord.Voucher_code,
        discountAmount: parseFloat(zohoRecord.Discount_amount || 0),
        arrivalTime: zohoRecord.Arrival_time,
        currency: zohoRecord.Currency1 || 'EUR',
        isPrivate: zohoRecord.private === true || zohoRecord.private === 'true' || zohoRecord.Private === true || zohoRecord.Private === 'true',
    };
}

/**
 * Map Room data to Zoho format
 */
export function mapRoomToZoho(room: any): ZohoRecord {
    return {
        Name: `${room.number} - ${room.name}`,
        Room_Name: room.name,
        Base_Price: room.basePrice,
        Capacity: room.capacity,
        Max_Adults: room.maxAdults,
        Max_Children: room.maxChildren,
        Min_Nights: room.minNights,
        Room_Type: room.roomType,
        Smoking_Policy: room.smokingPolicy,
        Floor: room.floor,
        View_Type: room.viewType,
        Beds24_Room_ID: room.externalId,
        BookingCom_Room_ID: room.bookingComRoomId,
        Airbnb_Room_ID: room.airbnbRoomId,
        Internal_Name: room.internalName,
        // New fields from Beds24 sync
        Max_Stay: room.maxStay,
        Max_Occupancy: room.maxOccupancy,
        Quantity: room.quantity,
        Room_Size: room.size,
        Size_Unit: room.sizeUnit,
        Rack_Rate: room.rackRate,
        Cleaning_Fee: room.cleaningFee,
        Security_Deposit: room.securityDeposit,
        Sort_Order: room.sortOrder,
        Description: room.description,
        Amenities: room.amenities,
    };
}

/**
 * Map Zoho room to Prisma format
 */
function mapZohoToRoom(zohoRecord: ZohoRecord): any {
    return {
        id: zohoRecord.id,
        number: zohoRecord.Name?.split(' - ')[0] || '',
        name: zohoRecord.Room_Name,
        basePrice: parseFloat(zohoRecord.Base_Price || 0),
        capacity: parseInt(zohoRecord.Capacity || 2),
        maxAdults: parseInt(zohoRecord.Max_Adults || 2),
        maxChildren: parseInt(zohoRecord.Max_Children || 0),
        minNights: parseInt(zohoRecord.Min_Nights || 1),
        roomType: zohoRecord.Room_Type,
        smokingPolicy: zohoRecord.Smoking_Policy,
        floor: zohoRecord.Floor,
        viewType: zohoRecord.View_Type,
        externalId: zohoRecord.Beds24_Room_ID,
        bookingComRoomId: zohoRecord.BookingCom_Room_ID,
        airbnbRoomId: zohoRecord.Airbnb_Room_ID,
        internalName: zohoRecord.Internal_Name,
        // Property link needs to be handled separately or via lookup
        zohoAdminId: zohoRecord.Property?.id
    };
}

/**
 * Resolve a room's Zoho CRM ID from local room data.
 * In production, Room.id is typically the 18-digit Zoho ID.
 * But rooms created by Beds24 import use CUIDs, so we need to search.
 */
async function resolveRoomZohoId(room: any): Promise<string | undefined> {
    if (!room) return undefined;
    // If room.id is already a Zoho-format numeric ID, use it directly
    if (/^\d{15,}$/.test(room.id)) return room.id;
    // Search Zoho Rooms by Beds24 Room ID
    if (room.externalId) {
        try {
            const result = await zohoClient.searchRecords(
                `select id from Rooms where Beds24_Room_ID = '${room.externalId}'`
            );
            if (result.data && result.data.length > 0) {
                return result.data[0].id;
            }
        } catch {
            // Fall through
        }
    }
    // Search by room name as last resort
    if (room.name) {
        try {
            const result = await zohoClient.searchRecords(
                `select id from Rooms where Room_Name = '${room.name.replace(/'/g, "\\'")}'`
            );
            if (result.data && result.data.length > 0) {
                return result.data[0].id;
            }
        } catch {
            // Fall through
        }
    }
    console.warn(`[ZohoService] Could not resolve Zoho Room ID for room ${room.id} (${room.name})`);
    return undefined;
}

/**
 * Booking Service - Zoho CRM backed
 */
export const bookingService = {
    /**
     * Create a new booking in Zoho CRM, then sync to local DB
     */
    async create(bookingData: any) {
        // 1. Create or link Guest record in local DB
        let guestId = bookingData.guestId || null;
        if (!guestId && bookingData.guestEmail) {
            // Try to find by email
            const existingGuest = await prisma.guest.findUnique({
                where: { email: bookingData.guestEmail },
            });
            if (existingGuest) {
                guestId = existingGuest.id;
            } else {
                // Create new Guest
                const nameParts = (bookingData.guestName || '').trim().split(/\s+/);
                const newGuest = await prisma.guest.create({
                    data: {
                        name: bookingData.guestName,
                        email: bookingData.guestEmail || null,
                        phone: bookingData.guestPhone || null,
                        firstName: nameParts[0] || null,
                        lastName: nameParts.slice(1).join(' ') || null,
                    },
                });
                guestId = newGuest.id;
                console.log('[ZohoService] Created new Guest:', guestId);
            }
        }

        const localRoom = await prisma.room.findUnique({
            where: { id: bookingData.roomId },
            include: { property: true },
        });
        const useLegacyBeds24 = localRoom?.property?.syncMode === 'BEDS24_LEGACY';

        // 2. Create in Beds24 ONLY if this property is still on BEDS24_LEGACY mode
        if (!bookingData.externalId && useLegacyBeds24) {
            console.log('[ZohoService] Pushing new booking to Beds24 (BEDS24_LEGACY)...');
            try {
                const beds24Id = await createBeds24Booking(bookingData);
                if (beds24Id) {
                    console.log(`[ZohoService] Beds24 Booking Created: ${beds24Id}`);
                    bookingData.externalId = beds24Id.toString();
                    bookingData.source = 'DIRECT'; // Ensure source is set
                }
            } catch (error) {
                console.error('[ZohoService] Failed to push to Beds24:', error);
            }
        }

        // 3. Save to local database FIRST (source of truth)
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { roomNumber, guestPhone: _phone, isNewGuest: _new, ...bookingDataForDb } = bookingData;

        let localBooking = await prisma.booking.create({
            data: {
                ...bookingDataForDb,
                propertyId: bookingDataForDb.propertyId || localRoom?.propertyId || null,
                guestId,
                status: bookingData.status || 'CONFIRMED',
            }
        });

        // 4. Sync to Zoho CRM (non-fatal, backgroundable)
        try {
            await bookingService.syncToZoho(localBooking, localRoom || { id: bookingData.roomId });
            const updated = await prisma.booking.findUnique({ where: { id: localBooking.id } });
            if (updated) localBooking = updated;
        } catch (zohoError: any) {
            console.error('[ZohoService] Non-fatal Zoho sync failed during booking creation:', zohoError?.message);
            await logToStef('error', `Zoho sync failed for booking ${localBooking.id}`, {
                bookingId: localBooking.id,
                guestName: localBooking.guestName,
                error: zohoError?.message,
            });
        }

        return localBooking;
    },

    /**
     * Update a booking in local DB, Zoho CRM, and Beds24
     */
    async update(id: string, updates: any) {
        // Fetch existing from local DB
        const existing = await prisma.booking.findUnique({
            where: { id },
            include: { room: { include: { property: true } } }
        });
        if (!existing) throw new Error('Booking not found');

        // 1. Sync to local database
        const localBooking = await prisma.booking.update({
            where: { id },
            data: updates,
            include: { room: { include: { property: true } } }
        });

        // 2. Sync to Zoho CRM via syncToZoho (handles deduplication, room resolution, and zohoId updates)
        if (process.env.ZOHO_CLIENT_ID !== 'dummy') {
            try {
                await bookingService.syncToZoho(localBooking, localBooking.room);
            } catch (error) {
                console.warn(`[ZohoService] Zoho sync failed for booking ${id}, continuing:`, error);
            }
        }

        // 3. Sync to Beds24 ONLY when property is in BEDS24_LEGACY mode
        if (existing.externalId && existing.room?.property?.syncMode === 'BEDS24_LEGACY') {
            try {
                await updateBeds24Booking(existing.externalId, {
                    checkIn: localBooking.checkIn,
                    checkOut: localBooking.checkOut,
                    guestName: localBooking.guestName,
                    guestEmail: localBooking.guestEmail || undefined,
                    numAdults: localBooking.numAdults,
                    numChildren: localBooking.numChildren,
                    totalPrice: localBooking.totalPrice || undefined,
                    status: localBooking.status,
                }, existing.room?.property?.beds24RefreshToken || undefined);
            } catch (err) {
                console.warn('[ZohoService] Beds24 update failed (non-fatal):', err);
            }
        }

        return localBooking;
    },

    /**
     * Delete a booking from Zoho CRM, Beds24, and local DB
     */
    async delete(id: string) {
        // 0. Get booking to find externalId and zohoId
        const booking = await prisma.booking.findUnique({
            where: { id },
            include: { room: { include: { property: true } } }
        });

        if (booking?.externalId && booking.room?.property?.syncMode === 'BEDS24_LEGACY') {
            console.log(`[ZohoService] Cancelling Beds24 booking ${booking.externalId}...`);
            try {
                await cancelBeds24Booking(booking.externalId, booking.room?.property?.beds24RefreshToken || undefined);
            } catch (err) {
                console.error('[ZohoService] Failed to cancel in Beds24:', err);
            }
        }

        // 1. Delete from Zoho CRM (use booking.zohoId if available, or id if it's already a numeric Zoho ID)
        const zohoRecordId = booking?.zohoId || (/^\d{15,}$/.test(id) ? id : null);
        if (zohoRecordId && process.env.ZOHO_CLIENT_ID !== 'dummy') {
            try {
                await zohoClient.deleteRecord(ZOHO_MODULES.BOOKINGS, zohoRecordId);
                console.log(`[ZohoService] Deleted Zoho record ${zohoRecordId}`);
            } catch (err) {
                console.warn(`[ZohoService] Zoho delete failed for booking ${zohoRecordId}, continuing with local delete:`, err);
            }
        }

        // 2. Delete from local database
        await prisma.booking.delete({
            where: { id }
        });
    },

    /**
     * Sync all bookings from Zoho to local DB
     */
    async syncFromZoho() {
        if (process.env.ZOHO_CLIENT_ID === 'dummy') return 0;

        const response = await zohoClient.getRecords(ZOHO_MODULES.BOOKINGS, {
            per_page: 200,
            fields: ['id', 'Name', 'Property_ID', 'Guest', 'Room', 'Check_In', 'Check_Out', 'Total_Price', 'Number_of_Adults', 'Number_of_Children', 'Guest_Ages', 'Booking_Notes', 'Payment_Method', 'Payment_Timing', 'Status', 'Bookingcom_order_ID', 'Voucher_code']
        });

        const zagrodaRecords = (response.data || []).filter((r) => !isExternalTenantZohoRecord(r));

        for (const zohoRecord of zagrodaRecords) {
            const bookingData = mapZohoToBooking(zohoRecord);

            await prisma.booking.upsert({
                where: { id: zohoRecord.id },
                create: bookingData,
                update: bookingData
            });
        }

        return response.data.length;
    },

    /**
     * Sync an existing local booking to Zoho CRM (e.g. after Beds24 import)
     */
    async syncToZoho(localBooking: any, room: any) {
        if (process.env.ZOHO_CLIENT_ID === 'dummy') {
            console.log('[ZohoService] Skipping syncToZoho (CI Mode)');
            return;
        }

        console.log(`[ZohoService] Syncing booking ${localBooking.id} to Zoho...`);

        // 1. Find or create contact in Zoho
        // IMPORTANT: Only create/link a contact if we have an email to search by.
        // Without email, we'd create a new blank contact which would overwrite
        // the existing Guest link on the Zoho booking record.
        let contactId: string | undefined;
        if (localBooking.guestName && localBooking.guestName !== 'Guest' && localBooking.guestEmail) {
            try {
                contactId = await findOrCreateContact(localBooking.guestName, localBooking.guestEmail);
            } catch (err) {
                console.warn('[ZohoService] Could not find/create contact, proceeding without:', err);
            }
        } else if (!localBooking.guestEmail) {
            console.log(`[ZohoService] Skipping contact creation — no email for "${localBooking.guestName}". Existing Zoho Guest link will be preserved.`);
        }

        // 2. Map booking to Zoho format
        const roomZohoId = await resolveRoomZohoId(room);
        const zohoData = mapBookingToZoho({
            ...localBooking,
            roomNumber: room?.number || room?.name || 'Room',
            propertyCode: room?.property?.propertyCode || localBooking.propertyCode || 'ZAT',
        }, contactId, roomZohoId);

        // 3. Upsert: update if zohoId exists, search by Beds24ID, or create new
        try {
            let zohoRecordId: string | undefined;

            // Option A: Already have zohoId → update existing record
            if (localBooking.zohoId) {
                try {
                    await zohoClient.updateRecord(ZOHO_MODULES.BOOKINGS, localBooking.zohoId, zohoData);
                    zohoRecordId = localBooking.zohoId;
                    console.log(`[ZohoService] Updated existing Zoho record: ${zohoRecordId}`);
                } catch (updateErr) {
                    console.warn(`[ZohoService] Update failed for zohoId ${localBooking.zohoId}, will try search/create:`, updateErr);
                }
            }

            // Option B: Search Zoho by Beds24ID
            if (!zohoRecordId && localBooking.externalId) {
                try {
                    const searchResult = await zohoClient.searchRecords(
                        `select id from ${ZOHO_MODULES.BOOKINGS} where Beds24ID = '${localBooking.externalId}'`
                    );
                    if (searchResult.data && searchResult.data.length > 0) {
                        zohoRecordId = searchResult.data[0].id!;
                        await zohoClient.updateRecord(ZOHO_MODULES.BOOKINGS, zohoRecordId, zohoData);
                        console.log(`[ZohoService] Found by Beds24ID and updated Zoho record: ${zohoRecordId}`);
                    }
                } catch (searchErr) {
                    console.warn('[ZohoService] Search by Beds24ID failed:', searchErr);
                }
            }

            // Option B2: Search Zoho by Beds25ID (Bug #3 fix — extra dedup guard)
            if (!zohoRecordId && localBooking.id) {
                try {
                    const searchResult = await zohoClient.searchRecords(
                        `select id from ${ZOHO_MODULES.BOOKINGS} where Beds25ID = '${localBooking.id}'`
                    );
                    if (searchResult.data && searchResult.data.length > 0) {
                        zohoRecordId = searchResult.data[0].id!;
                        await zohoClient.updateRecord(ZOHO_MODULES.BOOKINGS, zohoRecordId, zohoData);
                        console.log(`[ZohoService] Found by Beds25ID and updated Zoho record: ${zohoRecordId}`);
                    }
                } catch (searchErr) {
                    console.warn('[ZohoService] Search by Beds25ID failed:', searchErr);
                }
            }

            // Option B3: Search Zoho by Check-in and Check-out (Failsafe dedup for website bookings)
            if (!zohoRecordId && localBooking.checkIn && localBooking.checkOut) {
                try {
                    const formattedCheckIn = format(new Date(localBooking.checkIn), 'yyyy-MM-dd');
                    const formattedCheckOut = format(new Date(localBooking.checkOut), 'yyyy-MM-dd');
                    const query = `select id, Name, Guest, Room, Beds25ID from ${ZOHO_MODULES.BOOKINGS} where Check_In = '${formattedCheckIn}' and Check_Out = '${formattedCheckOut}'`;
                    const searchResult = await zohoClient.searchRecords(query);
                    
                    if (searchResult.data && searchResult.data.length > 0) {
                        // Find a match based on Room and Contact/Name
                        const match = searchResult.data.find((b: any) => {
                            if (isExternalTenantZohoRecord(b)) return false;
                            const roomMatch = !room?.id || b.Room?.id === room.id;
                            const beds25Match = b.Beds25ID === localBooking.id;
                            const contactMatch = contactId && b.Guest?.id === contactId;
                            const nameMatch = b.Name && localBooking.guestName && b.Name.toLowerCase().includes(localBooking.guestName.toLowerCase());
                            return roomMatch && (beds25Match || contactMatch || nameMatch);
                        });

                        if (match) {
                            zohoRecordId = match.id!;
                            await zohoClient.updateRecord(ZOHO_MODULES.BOOKINGS, zohoRecordId, zohoData);
                            console.log(`[ZohoService] Found existing Zoho record by Dates & Room/Guest and updated it: ${zohoRecordId}`);
                        }
                    }
                } catch (searchErr) {
                    console.warn('[ZohoService] Search by Dates failed:', searchErr);
                }
            }

            // Option C: Create new record (only if no existing record found)
            if (!zohoRecordId) {
                const zohoRecord = await zohoClient.createRecord(ZOHO_MODULES.BOOKINGS, zohoData);
                zohoRecordId = zohoRecord.id;
                console.log(`[ZohoService] Created new Zoho record: ${zohoRecordId}`);
            }

            // 4. Store zohoId back on local booking
            if (zohoRecordId && zohoRecordId !== localBooking.zohoId) {
                await prisma.booking.update({
                    where: { id: localBooking.id },
                    data: { zohoId: zohoRecordId },
                });
                console.log(`[ZohoService] Stored zohoId ${zohoRecordId} on booking ${localBooking.id}`);
            }

            return { id: zohoRecordId };
        } catch (error: any) {
            console.error(`[ZohoService] Failed to sync booking to Zoho:`, error);
            await logToStef('error', `Failed to sync booking ${localBooking.id} (${localBooking.guestName}) to Zoho`, {
                bookingId: localBooking.id,
                guestName: localBooking.guestName,
                error: error?.message,
            });
            throw error;
        }
    }
};

/**
 * Service for managing Room interactions
 */
export const roomService = {
    /**
     * Sync from Zoho to local DB
     */
    async syncFromZohoToLocal() {
        if (process.env.ZOHO_CLIENT_ID === 'dummy') return;

        const response = await zohoClient.getRecords(ZOHO_MODULES.ROOMS, {
            per_page: 200,
            fields: ['id', 'Name', 'Room_Name', 'Base_Price', 'Capacity', 'Max_Adults', 'Max_Children', 'Min_Nights', 'Room_Type', 'Smoking_Policy', 'Floor', 'View_Type', 'Beds24_Room_ID', 'BookingCom_Room_ID', 'Airbnb_Room_ID', 'Internal_Name', 'Property']
        });

        if (!response.data) return;

        // Get default property for connection
        const defaultProperty = await prisma.property.findFirst();
        let propertyId = defaultProperty?.id;

        if (!propertyId) {
            const newProp = await prisma.property.create({
                data: {
                    name: 'Main Property',
                    description: 'Default Property created by Zoho Sync',
                    email: process.env.ZOHO_CURRENT_USER_EMAIL || 'admin@example.com'
                }
            });
            propertyId = newProp.id;
        }

        const zagrodaRooms = (response.data || []).filter((r) => !isExternalTenantZohoRecord(r));
        for (const zohoRoom of zagrodaRooms) {
            const roomData = mapZohoToRoom(zohoRoom);
            await prisma.room.upsert({
                where: { id: zohoRoom.id },
                create: {
                    ...roomData,
                    property: { connect: { id: propertyId } }
                },
                update: roomData
            });
        }
        return response.data.length;
    },

    /**
    * Create a room in Zoho (from local)
    */
    async createInZoho(localRoom: any) {
        if (process.env.ZOHO_CLIENT_ID === 'dummy') return;

        const zohoData = mapRoomToZoho(localRoom);
        try {
            const zohoRecord = await zohoClient.createRecord(ZOHO_MODULES.ROOMS, zohoData);
            // Update local with Zoho ID if needed
            return zohoRecord;
        } catch (error) {
            console.error('[ZohoService] Failed to create room in Zoho:', error);
            throw error;
        }
    },

    /**
     * Create a room in Zoho CRM, then sync to local DB
     */
    async create(roomData: any) {
        let zohoRecord: any;
        if (process.env.ZOHO_CLIENT_ID === 'dummy') {
            console.log('Skipping Zoho Room Create (CI Mode)');
            zohoRecord = { id: `mock-room-id-${Date.now()}` };
        } else {
            const zohoData = mapRoomToZoho(roomData);
            zohoRecord = await zohoClient.createRecord(ZOHO_MODULES.ROOMS, zohoData);
        }

        const localRoom = await prisma.room.create({
            data: {
                id: zohoRecord.id,
                number: roomData.number,
                name: roomData.name || roomData.number,
                basePrice: roomData.basePrice || 0,
                capacity: roomData.capacity || 2,
                maxAdults: roomData.maxAdults || 2,
                maxChildren: roomData.maxChildren || 0,
                minNights: roomData.minNights || 1,
                property: { connect: { id: roomData.propertyId } },
            }
        });

        return localRoom;
    },

    /**
     * Update a room in Zoho CRM, then sync to local DB
     */
    async update(id: string, updates: any) {
        if (process.env.ZOHO_CLIENT_ID !== 'dummy') {
            const zohoData = mapRoomToZoho({ id, ...updates });
            await zohoClient.updateRecord(ZOHO_MODULES.ROOMS, id, zohoData);
        }

        const localRoom = await prisma.room.update({
            where: { id },
            data: updates,
        });

        return localRoom;
    },

    /**
     * Delete a room from Zoho CRM and local DB
     */
    async delete(id: string) {
        if (process.env.ZOHO_CLIENT_ID !== 'dummy') {
            await zohoClient.deleteRecord(ZOHO_MODULES.ROOMS, id);
        }

        await prisma.room.delete({
            where: { id },
        });
    },

    /**
     * Sync from Zoho
     * @deprecated use syncFromZohoToLocal
     */
    async syncFromZoho() {
        return this.syncFromZohoToLocal();
    }
};

/**
 * Service for Voucher Codes
 */
export const voucherService = {
    /**
     * Create a voucher in Zoho and sync to local
     */
    async create(voucherData: any) {
        if (process.env.ZOHO_CLIENT_ID === 'dummy') return;

        // 1. Create in Zoho
        const zohoData = {
            Name: voucherData.code,
            Discount_Type: voucherData.discountType, // Percentage / Fixed Amount
            Discount_Value: voucherData.discountValue,
            Currency1: voucherData.currency,
            Min_Nights: voucherData.minNights,
            Min_Booking_Value: voucherData.minBookingValue,
            Max_Uses: voucherData.maxUses,
            Valid_From: voucherData.validFrom ? format(new Date(voucherData.validFrom), 'yyyy-MM-dd') : null,
            Valid_Until: voucherData.validUntil ? format(new Date(voucherData.validUntil), 'yyyy-MM-dd') : null,
            Active: voucherData.isActive,
            Source: voucherData.source || 'ALL',
            Description: voucherData.description
        };

        try {
            const zohoRecord = await zohoClient.createRecord(ZOHO_MODULES.VOUCHER_CODES, zohoData);

            // 2. Create local shadow
            return await prisma.voucherCode.create({
                data: {
                    ...voucherData,
                    id: zohoRecord.id, // Use Zoho ID as local ID
                }
            });
        } catch (error) {
            console.error('[ZohoService] Failed to create voucher:', error);
            throw error;
        }
    },

    /**
     * Validate a voucher code against local DB (fast)
     */
    async validate(code: string, bookingContext: { totalAmount: number, nights: number, date: Date }) {
        const voucher = await prisma.voucherCode.findUnique({
            where: { code }
        });

        if (!voucher) return { valid: false, reason: 'Invalid code' };
        if (!voucher.isActive) return { valid: false, reason: 'Code inactive' };

        // Date checks
        if (voucher.validFrom && new Date(voucher.validFrom) > bookingContext.date) return { valid: false, reason: 'Code not yet valid' };
        if (voucher.validUntil && new Date(voucher.validUntil) < bookingContext.date) return { valid: false, reason: 'Code expired' };

        // Constraints
        if (voucher.minNights && bookingContext.nights < voucher.minNights) return { valid: false, reason: `Minimum ${voucher.minNights} nights required` };
        if (voucher.minBookingValue && bookingContext.totalAmount < voucher.minBookingValue) return { valid: false, reason: `Minimum value of ${voucher.minBookingValue} required` };
        if (voucher.maxUses && voucher.usedCount >= voucher.maxUses) return { valid: false, reason: 'Code usage limit reached' };

        // Calculate discount
        let discountAmount = 0;
        if (voucher.discountType === 'Percentage') {
            discountAmount = (bookingContext.totalAmount * voucher.discountValue) / 100;
        } else {
            discountAmount = voucher.discountValue;
        }

        return {
            valid: true,
            discountAmount,
            voucher
        };
    },

    /**
     * Redeem a voucher (increment count in Zoho and Local)
     */
    async redeem(voucherId: string, bookingId: string, discountApplied: number) {
        // 1. Update local
        const updatedVoucher = await prisma.voucherCode.update({
            where: { id: voucherId },
            data: { usedCount: { increment: 1 } }
        });

        await prisma.voucherRedemption.create({
            data: {
                voucherId,
                bookingId,
                discountApplied
            }
        });

        // 2. Sync usage to Zoho
        if (process.env.ZOHO_CLIENT_ID !== 'dummy') {
            try {
                await zohoClient.updateRecord(ZOHO_MODULES.VOUCHER_CODES, voucherId, {
                    Used_Count: updatedVoucher.usedCount
                });
            } catch (err) {
                console.error('[ZohoService] Failed to update voucher usage in Zoho:', err);
                // Non-blocking, can rely on local count
            }
        }

        return updatedVoucher;
    }
};

/**
 * Service for managing Property (Booking Admins) interactions
 */
export const propertyService = {
    /**
     * Map Zoho Property (Booking Admin) to Local
     */
    mapZohoToProperty(zohoRecord: ZohoRecord): any {
        return {
            id: zohoRecord.id, // Use Zoho ID as local ID
            name: zohoRecord.Property_Name || zohoRecord.Name, // Fallback
            description: zohoRecord.Description, // If exists
            address: zohoRecord.Address, // If exists
            email: zohoRecord.Email,
            phone: zohoRecord.Phone, // If exists
            latitude: parseFloat(zohoRecord.Latitude || 0),
            longitude: parseFloat(zohoRecord.Longitude || 0),
            starRating: parseFloat(zohoRecord.Star_Rating || 0),
            propertyType: zohoRecord.Property_Type,
            currency: zohoRecord.Currency,
            timezone: zohoRecord.Timezone,
            checkInTime: zohoRecord.Check_In_Time,
            checkOutTime: zohoRecord.Check_Out_Time,
            defaultCancellationPolicy: zohoRecord.Cancellation_Policy,
            facilities: zohoRecord.Facilities,
            logoUrl: zohoRecord.Property_Logo,
            externalId: zohoRecord.Beds24_Property_ID,
            bookingComId: zohoRecord.BookingCom_Property_ID,
            airbnbId: zohoRecord.Airbnb_Property_ID,
            zohoAdminId: zohoRecord.id // The Zoho ID itself
        };
    },

    /**
     * Map Local Property to Zoho
     */
    mapPropertyToZoho(property: any): ZohoRecord {
        return {
            Property_Name: property.name,
            Email: property.email,
            Latitude: property.latitude,
            Longitude: property.longitude,
            Star_Rating: property.starRating,
            Property_Type: property.propertyType,
            Currency: property.currency,
            Timezone: property.timezone,
            Check_In_Time: property.checkInTime,
            Check_Out_Time: property.checkOutTime,
            Cancellation_Policy: property.defaultCancellationPolicy,
            Facilities: property.facilities,
            Property_Logo: property.logoUrl,
            Beds24_Property_ID: property.externalId,
            BookingCom_Property_ID: property.bookingComId,
            Airbnb_Property_ID: property.airbnbId
        };
    },

    /**
     * Sync from Zoho to Local
     */
    async syncFromZohoToLocal() {
        if (process.env.ZOHO_CLIENT_ID === 'dummy') return;

        try {
            const response = await zohoClient.getRecords(ZOHO_MODULES.BOOKING_ADMINS, {
                per_page: 50
            });

            console.log(`[ZohoService] Syncing Properties. Found ${response.data.length} records.`);

            for (const zohoRecord of response.data) {
                const propertyData = this.mapZohoToProperty(zohoRecord);

                await prisma.property.upsert({
                    where: { zohoAdminId: zohoRecord.id },
                    create: {
                        ...propertyData,
                        // Since we use zohoAdminId as specific link, we can just use that.
                        // But ID in Prisma is CUID by default. We should probably keep it CUID unless we want to force Zoho ID.
                        // mapZohoToProperty sets 'id' to zohoRecord.id. 
                        // If we want to keep CUIDs, we should remove 'id' from map and let Prisma generate, 
                        // OR use Zoho ID as the ID. Using Zoho ID as ID is cleaner for sync but tight coupling.
                        // Let's stick to using Zoho ID as the ID for properties to make relation mapping easier.
                    },
                    update: propertyData
                });
            }
        } catch (error) {
            console.error('[ZohoService] Failed to sync properties from Zoho:', error);
            throw error;
        }
    }
};

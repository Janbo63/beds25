import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');
const nodeRequire = createRequire(import.meta.url);

function loadTsModule(relPath, customMocks = {}) {
    const absPath = path.join(repoRoot, relPath);
    const source = fs.readFileSync(absPath, 'utf8');
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true,
        },
        fileName: absPath,
    });

    const mod = { exports: {} };
    const req = (specifier) => {
        if (Object.prototype.hasOwnProperty.call(customMocks, specifier)) {
            return customMocks[specifier];
        }
        return nodeRequire(specifier);
    };
    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', outputText);
    fn(mod.exports, req, mod, absPath, path.dirname(absPath));
    return mod.exports;
}

const statusMap = loadTsModule('src/lib/status-map.ts');

function createHarness(options = {}) {
    const calls = {
        bookingUpdates: [],
        bookingCreates: [],
        zohoUpdateRecord: [],
        zohoSearchRecords: [],
        syncToZoho: [],
        webhookLogs: [],
    };

    const room = options.room || {
        id: 'room-1',
        number: '101',
        name: 'Alpaca Suite',
        externalId: '501',
    };

    let currentBooking = options.existingBooking ? { ...options.existingBooking } : null;

    const prismaMock = {
        room: {
            findUnique: async () => room,
        },
        booking: {
            findFirst: async () => (currentBooking ? { ...currentBooking } : null),
            findUnique: async () => (currentBooking ? { ...currentBooking } : null),
            update: async ({ where, data }) => {
                calls.bookingUpdates.push({ where, data });
                if (currentBooking && currentBooking.id === where.id) {
                    currentBooking = { ...currentBooking, ...data };
                }
                return currentBooking ? { ...currentBooking } : null;
            },
            create: async ({ data }) => {
                calls.bookingCreates.push({ data });
                currentBooking = { id: 'created-booking-1', ...data };
                return { ...currentBooking };
            },
        },
        guest: {
            findFirst: async () => null,
            update: async () => ({}),
            create: async ({ data }) => ({ id: 'guest-1', ...data }),
        },
        webhookLog: {
            create: async ({ data }) => {
                calls.webhookLogs.push(data);
                return data;
            },
        },
    };

    const zohoClientMock = {
        updateRecord: async (moduleName, id, data) => {
            calls.zohoUpdateRecord.push({ moduleName, id, data });
            if (options.failDirectZohoUpdate && id === options.failDirectZohoUpdate) {
                throw new Error('Zoho CRM error (INVALID_DATA): the id given seems to be invalid');
            }
            return { id, ...data };
        },
        searchRecords: async (query) => {
            calls.zohoSearchRecords.push(query);
            if (options.coqlResult) {
                return options.coqlResult(query);
            }
            return { data: [] };
        },
    };

    const zohoServiceMock = {
        ZOHO_MODULES: { BOOKINGS: 'Bookings' },
        isExternalTenantZohoRecord: (rec) => Boolean(rec?.Property_ID && rec.Property_ID !== 'ZAT'),
        bookingService: {
            syncToZoho: async (booking, targetRoom) => {
                calls.syncToZoho.push({ booking: { ...booking }, room: targetRoom });
                return { id: booking?.zohoId || 'synced-zoho-id' };
            },
        },
    };

    const beds24Mock = {
        fetchSingleBeds24Booking: async () => options.apiFallbackBooking || null,
    };

    const nextServerMock = {
        NextRequest: class {},
        NextResponse: {
            json: (body, init = {}) => ({
                status: init.status ?? 200,
                body,
                json: async () => body,
            }),
        },
    };

    const routeMod = loadTsModule('src/app/api/webhooks/beds24/route.ts', {
        'next/server': nextServerMock,
        '@/lib/prisma': { __esModule: true, default: prismaMock },
        '@/lib/zoho': { __esModule: true, default: zohoClientMock },
        '@/lib/zoho-service': zohoServiceMock,
        '@/lib/status-map': statusMap,
        '@/lib/beds24': beds24Mock,
    });

    const invokePost = async (payload) => {
        const req = {
            headers: { get: () => 'application/json' },
            text: async () => JSON.stringify(payload),
        };
        return routeMod.POST(req);
    };

    return {
        invokePost,
        calls,
        getBooking: () => currentBooking,
    };
}

test('mapChannelSource resolves OTA imports and Beds24 fallbacks accurately', () => {
    assert.equal(statusMap.mapChannelSource('', 'BEDS24', 'asimon.189615@guest.booking.com'), 'Booking.com');
    assert.equal(statusMap.mapChannelSource('', '[referer]', 'guest@guest.booking.com'), 'Booking.com');
    assert.equal(statusMap.mapChannelSource('19', 'BEDS24'), 'Booking.com');
    assert.equal(statusMap.mapChannelSource('BEDS24', 'Booking.com'), 'Booking.com');
    assert.equal(statusMap.mapChannelSource('', 'BEDS24', 'guest@guest.airbnb.com'), 'Airbnb');
    assert.equal(statusMap.mapChannelSource('', 'BEDS24'), 'Beds24');
    assert.equal(statusMap.mapChannelSource('BEDS24', ''), 'Beds24');
    assert.equal(statusMap.mapChannelSource('beds24', null), 'Beds24');
    assert.equal(statusMap.mapChannelSource('BEDS25_DIRECT', 'BEDS24'), 'Website');
    assert.equal(statusMap.mapChannelSource('direct', ''), 'Direct');
    assert.equal(statusMap.mapChannelSource(null, null), 'Manual');
});

test('Beds24 CANCELLED webhook syncs status-only Booking_status=Cancelled to Zoho for website booking with zohoBookingDealId', async () => {
    const prevClientId = process.env.ZOHO_CLIENT_ID;
    process.env.ZOHO_CLIENT_ID = 'test-client-id';

    try {
        const harness = createHarness({
            existingBooking: {
                id: 'booking-web-1',
                roomId: 'room-1',
                source: 'Website',
                status: 'DEPOSIT_PAID',
                zohoBookingDealId: '884394000002262001',
                zohoId: null,
                externalId: '95370751',
                stripeDepositId: 'pi_123',
                depositAmount: 150,
                totalPrice: 1500,
                guestName: 'Anna Kowalska',
                guestEmail: 'anna@example.com',
            },
        });

        const res = await harness.invokePost({
            bookId: '95370751',
            roomId: '501',
            status: '0',
            firstNight: '2026-10-28',
            lastNight: '2026-10-29',
            guestFirstName: 'Anna',
            guestLastName: 'Kowalska',
            guestEmail: 'anna@example.com',
            price: '0',
            referer: '[referer]',
        });

        assert.equal(res.status, 200);
        assert.equal(res.body.status, 'CANCELLED');

        const bookingUpdate = harness.calls.bookingUpdates[0];
        assert.equal(bookingUpdate.data.status, 'CANCELLED');
        assert.equal(Object.prototype.hasOwnProperty.call(bookingUpdate.data, 'depositAmount'), false);
        assert.equal(Object.prototype.hasOwnProperty.call(bookingUpdate.data, 'stripeDepositId'), false);
        assert.equal(Object.prototype.hasOwnProperty.call(bookingUpdate.data, 'totalPrice'), false);
        assert.equal(Object.prototype.hasOwnProperty.call(bookingUpdate.data, 'source'), false);

        assert.equal(harness.calls.syncToZoho.length, 0);
        assert.deepEqual(harness.calls.zohoUpdateRecord, [
            {
                moduleName: 'Bookings',
                id: '884394000002262001',
                data: { Booking_status: 'Cancelled' },
            },
        ]);

        const finalBooking = harness.getBooking();
        assert.equal(finalBooking.zohoId, '884394000002262001');
        assert.equal(finalBooking.depositAmount, 150);
        assert.equal(finalBooking.stripeDepositId, 'pi_123');
        assert.equal(finalBooking.totalPrice, 1500);
        assert.equal(finalBooking.source, 'Website');
    } finally {
        if (prevClientId === undefined) delete process.env.ZOHO_CLIENT_ID;
        else process.env.ZOHO_CLIENT_ID = prevClientId;
    }
});

test('Beds24 CONFIRMED echo-back webhook preserves DEPOSIT_PAID and skips Zoho updates', async () => {
    const prevClientId = process.env.ZOHO_CLIENT_ID;
    process.env.ZOHO_CLIENT_ID = 'test-client-id';

    try {
        const harness = createHarness({
            existingBooking: {
                id: 'booking-web-1',
                roomId: 'room-1',
                source: 'Website',
                status: 'DEPOSIT_PAID',
                zohoBookingDealId: '884394000002262001',
                zohoId: null,
                externalId: '95370751',
                stripeDepositId: 'pi_123',
                depositAmount: 150,
                totalPrice: 1500,
                guestName: 'Anna Kowalska',
                guestEmail: 'anna@example.com',
            },
        });

        const res = await harness.invokePost({
            bookId: '95370751',
            roomId: '501',
            status: '1',
            firstNight: '2026-10-28',
            lastNight: '2026-10-29',
            guestFirstName: 'Anna',
            guestLastName: 'Kowalska',
            guestEmail: 'anna@example.com',
            price: '1500',
            referer: '[referer]',
        });

        assert.equal(res.status, 200);
        assert.equal(harness.calls.bookingUpdates[0].data.status, undefined);
        assert.equal(harness.getBooking().status, 'DEPOSIT_PAID');
        assert.equal(harness.calls.syncToZoho.length, 0);
        assert.equal(harness.calls.zohoUpdateRecord.length, 0);
    } finally {
        if (prevClientId === undefined) delete process.env.ZOHO_CLIENT_ID;
        else process.env.ZOHO_CLIENT_ID = prevClientId;
    }
});

test('Beds24 CANCELLED webhook syncs already-synced OTA booking with zohoBookingDealId via bookingService.syncToZoho', async () => {
    const prevClientId = process.env.ZOHO_CLIENT_ID;
    process.env.ZOHO_CLIENT_ID = 'test-client-id';

    try {
        const harness = createHarness({
            existingBooking: {
                id: 'booking-ota-1',
                roomId: 'room-1',
                source: 'Booking.com',
                status: 'CONFIRMED',
                zohoBookingDealId: '884394000002239001',
                zohoId: '884394000002239001',
                externalId: '94372487',
                stripeDepositId: null,
                depositAmount: null,
                totalPrice: 1265,
                guestName: 'Alexej Simonov',
                guestEmail: 'asimon.189615@guest.booking.com',
            },
        });

        const res = await harness.invokePost({
            bookId: '94372487',
            roomId: '501',
            status: '0',
            firstNight: '2026-11-18',
            lastNight: '2026-11-20',
            guestFirstName: 'Alexej',
            guestLastName: 'Simonov',
            guestEmail: 'asimon.189615@guest.booking.com',
            price: '1265',
            referer: '[referer]',
        });

        assert.equal(res.status, 200);
        assert.equal(harness.calls.syncToZoho.length, 1);
        assert.equal(harness.calls.syncToZoho[0].booking.status, 'CANCELLED');
        assert.equal(harness.calls.syncToZoho[0].booking.source, 'Booking.com');
    } finally {
        if (prevClientId === undefined) delete process.env.ZOHO_CLIENT_ID;
        else process.env.ZOHO_CLIENT_ID = prevClientId;
    }
});

test('Beds24 CANCELLED webhook falls back to COQL lookup by Beds24ID when zohoId and zohoBookingDealId are absent on preserved booking', async () => {
    const prevClientId = process.env.ZOHO_CLIENT_ID;
    process.env.ZOHO_CLIENT_ID = 'test-client-id';

    try {
        const harness = createHarness({
            existingBooking: {
                id: 'booking-direct-1',
                roomId: 'room-1',
                source: 'Direct',
                status: 'CONFIRMED',
                zohoBookingDealId: null,
                zohoId: null,
                externalId: '94372499',
                stripeDepositId: null,
                depositAmount: null,
                totalPrice: 900,
                guestName: 'Jan Test',
                guestEmail: 'jan@example.com',
            },
            coqlResult: (query) => {
                if (query.includes("Beds24ID = '94372499'")) {
                    return { data: [{ id: '884394000009999001' }] };
                }
                return { data: [] };
            },
        });

        const res = await harness.invokePost({
            bookId: '94372499',
            roomId: '501',
            status: '0',
            firstNight: '2026-11-18',
            lastNight: '2026-11-20',
            guestFirstName: 'Jan',
            guestLastName: 'Test',
            guestEmail: 'jan@example.com',
            price: '900',
            referer: '[referer]',
        });

        assert.equal(res.status, 200);
        assert.equal(harness.calls.syncToZoho.length, 0);
        assert.equal(harness.calls.zohoSearchRecords.length, 1);
        assert.match(harness.calls.zohoSearchRecords[0], /Beds24ID = '94372499'/);
        assert.deepEqual(harness.calls.zohoUpdateRecord, [
            {
                moduleName: 'Bookings',
                id: '884394000009999001',
                data: { Booking_status: 'Cancelled' },
            },
        ]);
        assert.equal(harness.getBooking().zohoId, '884394000009999001');
    } finally {
        if (prevClientId === undefined) delete process.env.ZOHO_CLIENT_ID;
        else process.env.ZOHO_CLIENT_ID = prevClientId;
    }
});

test('Beds24 POST creating new OTA booking resolves Booking.com via relay email and Beds24 otherwise (never Manual)', async () => {
    const harnessBookingCom = createHarness();
    const res1 = await harnessBookingCom.invokePost({
        bookId: '96000001',
        roomId: '501',
        status: '1',
        firstNight: '2026-12-01',
        lastNight: '2026-12-02',
        guestFirstName: 'John',
        guestLastName: 'Doe',
        guestEmail: 'guest@guest.booking.com',
        price: '500',
        referer: '[referer]',
    });
    assert.equal(res1.status, 200);
    assert.equal(harnessBookingCom.calls.bookingCreates[0].data.source, 'Booking.com');

    const harnessGenericBeds24 = createHarness();
    const res2 = await harnessGenericBeds24.invokePost({
        bookId: '96000002',
        roomId: '501',
        status: '1',
        firstNight: '2026-12-05',
        lastNight: '2026-12-06',
        guestFirstName: 'Jane',
        guestLastName: 'Smith',
        guestEmail: 'jane@example.com',
        price: '500',
        referer: '[referer]',
    });
    assert.equal(res2.status, 200);
    assert.equal(harnessGenericBeds24.calls.bookingCreates[0].data.source, 'Beds24');
});

test('Beds24 CANCELLED webhook falls back to COQL when zohoBookingDealId returns INVALID_DATA and cancels all duplicate Zoho Bookings rows', async () => {
    const prevClientId = process.env.ZOHO_CLIENT_ID;
    process.env.ZOHO_CLIENT_ID = 'test-client-id';

    try {
        const harness = createHarness({
            existingBooking: {
                id: 'booking-dup-1',
                roomId: 'room-1',
                source: 'Website',
                status: 'DEPOSIT_PAID',
                zohoBookingDealId: '884394000001111001',
                zohoId: null,
                externalId: '94372555',
                stripeDepositId: 'pi_dup',
                depositAmount: 200,
                totalPrice: 2000,
                guestName: 'Marek Nowak',
                guestEmail: 'marek@example.com',
            },
            failDirectZohoUpdate: '884394000001111001',
            coqlResult: (query) => {
                if (query.includes("Beds24ID = '94372555'")) {
                    return {
                        data: [
                            { id: '884394000002222001', Property_ID: 'ZAT' },
                            { id: '884394000002222002', Property_ID: 'ZAT' },
                            { id: '884394000002222999', Property_ID: 'IZH' },
                        ],
                    };
                }
                return { data: [] };
            },
        });

        const res = await harness.invokePost({
            bookId: '94372555',
            roomId: '501',
            status: '0',
            firstNight: '2026-11-18',
            lastNight: '2026-11-20',
            guestFirstName: 'Marek',
            guestLastName: 'Nowak',
            guestEmail: 'marek@example.com',
            price: '2000',
            referer: '[referer]',
        });

        assert.equal(res.status, 200);
        assert.deepEqual(harness.calls.zohoUpdateRecord, [
            { moduleName: 'Bookings', id: '884394000001111001', data: { Booking_status: 'Cancelled' } },
            { moduleName: 'Bookings', id: '884394000002222001', data: { Booking_status: 'Cancelled' } },
            { moduleName: 'Bookings', id: '884394000002222002', data: { Booking_status: 'Cancelled' } },
        ]);
        assert.equal(harness.getBooking().zohoId, '884394000002222001');
    } finally {
        if (prevClientId === undefined) delete process.env.ZOHO_CLIENT_ID;
        else process.env.ZOHO_CLIENT_ID = prevClientId;
    }
});

test('zohoClient.updateRecord throws when Zoho returns HTTP 202 with data[0].status === error', async () => {
    const prevFetch = globalThis.fetch;
    const prevId = process.env.ZOHO_CLIENT_ID;
    const prevSecret = process.env.ZOHO_CLIENT_SECRET;
    const prevRefresh = process.env.ZOHO_REFRESH_TOKEN;
    const prevApiDomain = process.env.ZOHO_API_DOMAIN;

    process.env.ZOHO_CLIENT_ID = 'test-id';
    process.env.ZOHO_CLIENT_SECRET = 'test-secret';
    process.env.ZOHO_REFRESH_TOKEN = 'test-refresh';
    delete process.env.ZOHO_API_DOMAIN;

    const fetchCalls = [];
    globalThis.fetch = async (url, init) => {
        fetchCalls.push({ url: String(url), method: init?.method || 'GET' });
        if (String(url).includes('/oauth/v2/token')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    access_token: 'mock-access-token',
                    api_domain: 'https://www.zohoapis.eu',
                    token_type: 'Zoho-oauthtoken',
                    expires_in: 3600,
                }),
            };
        }
        return {
            ok: true,
            status: 202,
            text: async () => JSON.stringify({
                data: [{ status: 'error', code: 'INVALID_DATA', message: 'the id given seems to be invalid' }],
            }),
        };
    };

    try {
        const zohoMod = loadTsModule('src/lib/zoho.ts');
        const zohoClient = zohoMod.default;
        await assert.rejects(
            () => zohoClient.updateRecord('Bookings', '884394000001111001', { Booking_status: 'Cancelled' }),
            /INVALID_DATA/
        );
        assert.equal(fetchCalls[0].url.startsWith('https://accounts.zoho.eu/'), true);
        assert.equal(fetchCalls[1].url.startsWith('https://www.zohoapis.eu/crm/v6/Bookings/'), true);
    } finally {
        globalThis.fetch = prevFetch;
        if (prevId === undefined) delete process.env.ZOHO_CLIENT_ID;
        else process.env.ZOHO_CLIENT_ID = prevId;
        if (prevSecret === undefined) delete process.env.ZOHO_CLIENT_SECRET;
        else process.env.ZOHO_CLIENT_SECRET = prevSecret;
        if (prevRefresh === undefined) delete process.env.ZOHO_REFRESH_TOKEN;
        else process.env.ZOHO_REFRESH_TOKEN = prevRefresh;
        if (prevApiDomain === undefined) delete process.env.ZOHO_API_DOMAIN;
        else process.env.ZOHO_API_DOMAIN = prevApiDomain;
    }
});

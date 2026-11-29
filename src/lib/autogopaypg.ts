import crypto from 'crypto';
import axios from 'axios';
import { PaymentMethod } from './types';
import { getSiteSettings } from './settings';

/**
 * AutoGoPay QRIS Gateway (pg.autogopay.site) — BERBEDA dari AutoGopay lama (autogopay.net, lib/autogopay.ts).
 *
 * Base URL API : https://api-pg.autogopay.site   (pg.autogopay.site = dashboard/docs, BUKAN base URL API)
 * Auth         : header X-API-Key  (qg_live_… = produksi, qg_test_… = sandbox)
 * Endpoint     : POST /qris         -> buat QRIS (amount, merchant_ref)
 *                GET  /qris/{id}    -> detail transaksi
 *                GET  /transactions -> daftar transaksi (?q=merchant_ref, ?status=…)
 * Webhook      : POST ke Callback URL, event `payment.paid`, header X-Signature =
 *                lowercase_hex(HMAC-SHA256(raw_body, webhook_secret)).
 *
 * `merchant_ref` yang dikirim = invoice_no lokal (INV-… / TOP-…), jadi aman dari QRIS ganda
 * (nominal sama + ref sama = gateway mengembalikan transaksi yang sama) dan webhook bisa
 * dicocokkan balik ke order/top-up lokal. ID transaksi gateway disimpan di payment_data.gateway_tx_id.
 */

export const AUTOGOPAY_PG_DEFAULT_BASE_URL = 'https://api-pg.autogopay.site';
const MERCHANT_REF_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const TX_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export interface AutogopayPgConfig {
    apiKey: string;
    webhookSecret: string;
    baseUrl: string;
    /** true bila API key berawalan qg_test_ (mode sandbox) */
    sandbox: boolean;
}

// Admin sering menempel alamat dashboard (pg.autogopay.site) — itu bukan base URL API.
export function normalizeAutogopayPgBaseUrl(raw?: string): string {
    const v = String(raw || '').trim().replace(/\/+$/, '') || AUTOGOPAY_PG_DEFAULT_BASE_URL;
    try {
        const u = new URL(v);
        if (u.hostname.toLowerCase() === 'pg.autogopay.site') return AUTOGOPAY_PG_DEFAULT_BASE_URL;
    } catch {
        /* ditangani saat request */
    }
    return v;
}

export async function getAutogopayPgConfig(): Promise<AutogopayPgConfig> {
    let settings: any = {};
    try {
        settings = await getSiteSettings();
    } catch {
        settings = {};
    }
    const apiKey = String(settings.autogopaypg_api_key || process.env.AUTOGOPAY_PG_API_KEY || '').trim();
    return {
        apiKey,
        webhookSecret: String(settings.autogopaypg_webhook_secret || process.env.AUTOGOPAY_PG_WEBHOOK_SECRET || '').trim(),
        baseUrl: normalizeAutogopayPgBaseUrl(settings.autogopaypg_base_url || process.env.AUTOGOPAY_PG_BASE_URL),
        sandbox: apiKey.startsWith('qg_test_'),
    };
}

interface PgHttpResult {
    statusCode: number;
    json: any;
    raw: string;
    retryAfter: number | null;
}

async function pgRequest(
    config: Pick<AutogopayPgConfig, 'apiKey' | 'baseUrl'>,
    method: 'GET' | 'POST',
    apiPath: string,
    body?: Record<string, any>
): Promise<PgHttpResult> {
    if (!config.apiKey) throw new Error('API Key AutoGoPay PG belum dikonfigurasi');

    let url: URL;
    try {
        url = new URL(config.baseUrl + apiPath);
    } catch {
        throw new Error('Base URL AutoGoPay PG tidak valid');
    }
    if (url.protocol !== 'https:') throw new Error('Base URL AutoGoPay PG harus https://');

    try {
        const res = await axios.request({
            url: url.toString(),
            method,
            data: body,
            headers: {
                'X-API-Key': config.apiKey,
                Accept: 'application/json',
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                'User-Agent': 'KenziStore/1.0',
            },
            timeout: 15000,
            validateStatus: () => true,
            transformResponse: [(d) => d],
            responseType: 'text',
            maxRedirects: 0,
        });
        const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
        let json: any = null;
        try {
            json = raw ? JSON.parse(raw) : null;
        } catch {
            json = null;
        }
        const ra = Number(res.headers?.['retry-after']);
        return { statusCode: res.status, json, raw, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null };
    } catch (e: any) {
        if (e?.code === 'ECONNABORTED') throw new Error('AutoGoPay PG timeout');
        throw new Error('Network error: ' + (e?.message || e));
    }
}

/** Channel pembayaran (hanya QRIS). Fee gateway dipotong dari saldo merchant, pembeli membayar sesuai nominal. */
export function getAutogopayPgPaymentChannels(): PaymentMethod[] {
    return [
        {
            id: 'pm-autogopaypg-qris',
            code: 'QRIS',
            name: 'QRIS Otomatis',
            group_name: 'QRIS',
            image_url: 'https://wijayapay.com/storage/logo/payment/qris.png',
            fee_amount: 0,
            fee_percent: 0,
            min_trx: 1000,
            max_trx: 10000000,
            type_fee: 'merchant',
            is_active: true,
            tutorial_pembayaran:
                '1. Buka aplikasi yang mendukung pembayaran QRIS (DANA, GoPay, OVO, ShopeePay, BCA, Livin, dll).\n2. Pilih menu Scan / Bayar QRIS.\n3. Pindai kode QR yang tertera pada layar.\n4. Bayar tepat sesuai nominal yang tertera.\n5. Status lunas & kode lisensi otomatis keluar setelah pembayaran terdeteksi.',
        },
    ];
}

export interface AutogopayPgCharge {
    id: string;
    qr_string: string;
    qr_url: string | null;
    pay_url: string | null;
    total_payment: number;
    expired_at: string | null;
    is_test: boolean;
}

/**
 * Buat QRIS. Pesan error untuk pembeli dibuat ramah; detail teknis (API key salah, akun belum
 * disetujui, dsb.) hanya masuk log server supaya tidak bocor ke pembeli.
 */
export async function createAutogopayPgTransaction({
    merchant_ref,
    amount,
}: {
    merchant_ref: string;
    amount: number;
}): Promise<{ success: true; data: AutogopayPgCharge } | { success: false; message: string; raw?: any }> {
    const nominal = Math.round(Number(amount));
    if (!MERCHANT_REF_RE.test(merchant_ref)) return { success: false, message: 'Referensi pembayaran tidak valid.' };
    if (!Number.isFinite(nominal) || nominal <= 0) return { success: false, message: 'Nominal pembayaran tidak valid.' };

    try {
        const config = await getAutogopayPgConfig();
        const r = await pgRequest(config, 'POST', '/qris', { amount: nominal, merchant_ref });
        const d = r.json?.data;
        const ok = r.statusCode >= 200 && r.statusCode < 300 && r.json?.success && d?.id && (d?.qr_string || d?.qr_url);

        if (!ok) {
            console.warn(`[AutoGoPay PG Create] HTTP ${r.statusCode}: ${r.json?.message || String(r.raw || '').slice(0, 150)}`);
            let message = 'Gagal membuat QRIS. Coba lagi sebentar.';
            if (r.statusCode === 429) message = `Pembayaran sedang ramai, coba lagi dalam ${r.retryAfter ?? 30} detik.`;
            else if (r.statusCode === 503) message = 'Pembayaran QRIS sedang maintenance. Coba lagi nanti.';
            else if (r.statusCode === 401 || r.statusCode === 403) message = 'Pembayaran QRIS sementara tidak tersedia. Hubungi admin.';
            else if (r.statusCode === 400 && r.json?.message) message = String(r.json.message).slice(0, 160); // mis. nominal di luar batas
            return { success: false, message, raw: r.json };
        }

        // Idempotensi merchant_ref bisa mengembalikan transaksi lama — hanya yang masih pending yang boleh dipakai.
        const status = String(d.status || '').toLowerCase();
        if (status && status !== 'pending') {
            return { success: false, message: 'Tagihan sebelumnya sudah ' + (status === 'paid' ? 'dibayar.' : 'kedaluwarsa. Coba buat pesanan baru.') };
        }

        const expMs = Date.parse(String(d.expires_at_iso || ''));
        const total = Number(d.amount);
        return {
            success: true,
            data: {
                id: String(d.id),
                qr_string: String(d.qr_string || ''),
                qr_url: d.qr_url ? String(d.qr_url) : null,
                pay_url: d.pay_url ? String(d.pay_url) : null,
                total_payment: total > 0 ? total : nominal,
                // dipakai langsung frontend untuk hitung mundur — kalau tak bisa diparse kirim null (bukan NaN:NaN)
                expired_at: Number.isFinite(expMs) ? new Date(expMs).toISOString() : null,
                is_test: d.is_test === true,
            },
        };
    } catch (error: any) {
        console.warn('[AutoGoPay PG Create Error]:', error?.message || error);
        return { success: false, message: 'Koneksi ke gateway pembayaran gagal. Coba lagi sebentar.' };
    }
}

export type AutogopayPgNormalizedStatus = 'paid' | 'pending' | 'expired' | 'cancelled' | 'unknown';

/**
 * Cek status transaksi (cadangan webhook). Pakai GET /qris/{id} bila ID transaksi gateway tersimpan,
 * kalau tidak cari lewat merchant_ref. Mengembalikan null bila gagal / tidak cocok.
 * Catatan: `expired` bisa berubah jadi `paid` kalau pembayaran terkonfirmasi telat — webhook tetap dikirim
 * dan settleOrderPayment menerima order EXPIRED yang akhirnya lunas.
 */
export async function checkAutogopayPgStatus({
    merchantRef,
    txId,
}: {
    merchantRef: string;
    txId?: string | null;
}): Promise<{ status: AutogopayPgNormalizedStatus; raw?: any } | null> {
    try {
        const config = await getAutogopayPgConfig();
        let d: any = null;

        if (txId && TX_ID_RE.test(String(txId))) {
            const r = await pgRequest(config, 'GET', `/qris/${encodeURIComponent(String(txId))}`);
            if (!(r.statusCode >= 200 && r.statusCode < 300) || !r.json?.success) {
                console.warn('[AutoGoPay PG Status]:', r.json?.message || `HTTP ${r.statusCode}`);
                return null;
            }
            d = r.json?.data;
        } else {
            const r = await pgRequest(config, 'GET', `/transactions?q=${encodeURIComponent(merchantRef)}&limit=5`);
            if (!(r.statusCode >= 200 && r.statusCode < 300) || !r.json?.success) {
                console.warn('[AutoGoPay PG Status]:', r.json?.message || `HTTP ${r.statusCode}`);
                return null;
            }
            const items: any[] = Array.isArray(r.json?.data?.items) ? r.json.data.items : [];
            d = items.find((x) => String(x?.merchant_ref) === String(merchantRef)) || null;
        }

        if (!d?.status) return null;
        // Pastikan yang dibalas memang transaksi yang kita tanya
        if (d.merchant_ref && String(d.merchant_ref) !== String(merchantRef)) {
            console.warn(`[AutoGoPay PG Status] merchant_ref respons (${d.merchant_ref}) tidak cocok dengan ${merchantRef}`);
            return null;
        }
        // Transaksi sandbox tidak boleh melunasi order saat mode produksi (dan sebaliknya)
        if (d.is_test === true && !config.sandbox) return null;

        const s = String(d.status).toLowerCase();
        const status: AutogopayPgNormalizedStatus = s === 'paid' ? 'paid' : s === 'pending' ? 'pending' : s === 'expired' ? 'expired' : 'unknown';
        return { status, raw: stripQr(d) };
    } catch (error: any) {
        console.warn('[AutoGoPay PG Status Error]:', error?.message || error);
        return null;
    }
}

// Buang field yang tidak perlu ikut ke respons admin
function stripQr(d: any) {
    const { qr_string: _q, qr_url: _u, ...rest } = d || {};
    return rest;
}

/**
 * Test koneksi TANPA membuat QRIS: GET /transactions?limit=1.
 *   200 -> API key diterima   401 -> key salah/sudah diganti   403 -> akun live belum disetujui
 */
export async function testAutogopayPgConnection(config: Pick<AutogopayPgConfig, 'apiKey' | 'baseUrl'>): Promise<{ sandbox: boolean }> {
    const apiKey = String(config.apiKey || '').trim();
    const r = await pgRequest({ apiKey, baseUrl: normalizeAutogopayPgBaseUrl(config.baseUrl) }, 'GET', '/transactions?limit=1');
    if (r.statusCode >= 200 && r.statusCode < 300 && r.json?.success !== false) return { sandbox: apiKey.startsWith('qg_test_') };
    if (r.statusCode === 401) throw new Error(r.json?.message || 'API Key AutoGoPay PG tidak valid / sudah diganti (401)');
    if (r.statusCode === 403) throw new Error(r.json?.message || 'Akun AutoGoPay belum disetujui / ditangguhkan (403). Gunakan key sandbox (qg_test_) untuk uji coba.');
    throw new Error(r.json?.message || `AutoGoPay PG membalas HTTP ${r.statusCode}: ${String(r.raw || '').slice(0, 120)}`);
}

/**
 * Verifikasi signature webhook: X-Signature = lowercase_hex(HMAC-SHA256(raw_body, webhook_secret)).
 * Dihitung dari BYTE body mentah (jangan parse lalu serialize ulang). Perbandingan constant-time.
 */
export function verifyAutogopayPgSignature(rawBody: Buffer, signatureHeader: string | null | undefined, secret: string): boolean {
    const sig = String(signatureHeader || '').trim().toLowerCase();
    if (!secret || !rawBody?.length || !/^[0-9a-f]{64}$/.test(sig)) return false;
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(expected, 'utf8'));
}

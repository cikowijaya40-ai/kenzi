import { NextResponse } from 'next/server';
import { getAutogopayPgConfig, verifyAutogopayPgSignature } from '@/lib/autogopaypg';
import { creditPaidTopup, findTopupByRef } from '@/lib/wallet';
import { findOrderByRef, isOrderRef, settleOrderPayment } from '@/lib/checkout';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const ok = (body: Record<string, any> = { received: true }) => NextResponse.json(body, { status: 200 });

/**
 * Webhook AutoGoPay QRIS Gateway (pg.autogopay.site) — event `payment.paid`.
 *  1. Signature HMAC-SHA256 dihitung dari BYTE body mentah; salah → 401.
 *  2. Transaksi sandbox (is_test) diabaikan kecuali toko memang memakai key sandbox (qg_test_).
 *  3. ID transaksi gateway + nominal HARUS cocok dengan order/top-up lokal sebelum dilunasi.
 *  4. Idempotent: callback bisa terkirim berulang (retry/kirim ulang manual) — pelunasan di database memakai row lock.
 *  Balas 2xx secepatnya; 500 hanya untuk error sementara supaya gateway mengulang pengiriman.
 */
export async function POST(req: Request) {
    try {
        const raw = Buffer.from(await req.arrayBuffer());
        const config = await getAutogopayPgConfig();

        if (!verifyAutogopayPgSignature(raw, req.headers.get('x-signature'), config.webhookSecret)) {
            return new NextResponse('Unauthorized', { status: 401 });
        }

        let event: any;
        try { event = JSON.parse(raw.toString('utf8')); } catch { return new NextResponse('Bad Request', { status: 400 }); }

        // Event selain payment.paid tidak ada tindakan — balas 200 supaya tidak diulang terus.
        if (event?.event !== 'payment.paid') return ok({ ignored: 'event' });

        const d = event?.data;
        if (!d?.id || typeof d.merchant_ref !== 'string' || !d.merchant_ref) return new NextResponse('Bad Request', { status: 400 });

        // Transaksi sandbox tidak boleh melunasi order sungguhan.
        if (d.is_test === true && !config.sandbox) return ok({ ignored: 'sandbox' });
        if (String(d.status || '').toLowerCase() !== 'paid') return ok({ ignored: 'status' });

        const reference = d.merchant_ref;
        const paidAmount = Number(d.amount);
        if (!Number.isFinite(paidAmount) || paidAmount <= 0) return new NextResponse('Bad Request', { status: 400 });

        // Pesanan produk langsung (INV-…) vs top up saldo (TOP-…)
        if (isOrderRef(reference)) {
            const o = await findOrderByRef(reference);
            if (!o) { console.warn(`[Webhook AutoGoPay PG] order ${reference} tidak ditemukan`); return ok({ ignored: 'not_found' }); }
            const pd: any = o.payment_data || {};
            if (pd.gateway_provider !== 'autogopay_pg' || String(pd.gateway_tx_id || '') !== String(d.id)) {
                console.error(`[Webhook AutoGoPay PG] ID transaksi tidak cocok untuk ${reference} (webhook=${d.id}, order=${pd.gateway_tx_id}) — TIDAK diproses`);
                return ok({ ignored: 'mismatch' });
            }
            const out = await settleOrderPayment(reference, paidAmount);
            console.log(`[Webhook AutoGoPay PG] order ${reference} → ${out}`);
            if (out === 'error') return new NextResponse('Retry', { status: 500 }); // error sementara → gateway mengulang
            return ok();
        }

        const t = await findTopupByRef(reference);
        if (!t) { console.warn(`[Webhook AutoGoPay PG] top up ${reference} tidak ditemukan`); return ok({ ignored: 'not_found' }); }
        const tpd: any = t.payment_data || {};
        if (tpd.gateway_provider !== 'autogopay_pg' || String(tpd.gateway_tx_id || '') !== String(d.id)) {
            console.error(`[Webhook AutoGoPay PG] ID transaksi tidak cocok untuk ${reference} — TIDAK dikreditkan`);
            return ok({ ignored: 'mismatch' });
        }
        const out = await creditPaidTopup(t.invoice_no, paidAmount);
        console.log(`[Webhook AutoGoPay PG] ${t.invoice_no} → ${out}`);
        if (out === 'error') return new NextResponse('Retry', { status: 500 });
        return ok();
    } catch (e) {
        console.error('[Webhook AutoGoPay PG Error]', e);
        return new NextResponse('Error', { status: 500 });
    }
}

export async function GET() {
    return NextResponse.json({ success: true, message: 'Webhook AutoGoPay PG aktif.' });
}

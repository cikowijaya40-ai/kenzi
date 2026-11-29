import { NextResponse } from 'next/server';
import { verifyAdminAuth, sameOrigin } from '@/lib/security';
import { getAutogopayPgConfig, testAutogopayPgConnection } from '@/lib/autogopaypg';
import { MASK } from '@/lib/settings';

export const dynamic = 'force-dynamic';

/**
 * Test koneksi AutoGoPay PG TANPA membuat QRIS (GET /transactions?limit=1).
 * Body (opsional): { apiKey, baseUrl } — kalau kosong/bertopeng dipakai nilai yang sudah tersimpan.
 */
export async function POST(req: Request) {
    if (!sameOrigin(req)) return NextResponse.json({ success: false, message: 'Origin tidak valid' }, { status: 403 });
    if (!(await verifyAdminAuth(req))) {
        return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 });
    }
    try {
        const body = await req.json().catch(() => ({}));
        const saved = await getAutogopayPgConfig();

        // Form admin memuat nilai bertopeng (••••abcd); topeng dianggap kosong → pakai key tersimpan.
        const rawKey = String(body.apiKey || '').trim();
        const apiKey = rawKey && !rawKey.startsWith(MASK) ? rawKey : saved.apiKey;
        const baseUrl = String(body.baseUrl || '').trim() || saved.baseUrl;

        if (!apiKey) {
            return NextResponse.json({
                success: false,
                message: 'API Key AutoGoPay PG belum diisi. Buat key (awalan qg_live_ atau qg_test_) di dashboard pg.autogopay.site → Pengaturan, lalu tempel di sini.',
            });
        }

        const r = await testAutogopayPgConnection({ apiKey, baseUrl });
        return NextResponse.json({
            success: true,
            message: r.sandbox
                ? 'Koneksi berhasil (mode SANDBOX, key qg_test_). QR dummy & pembayaran simulasi — ganti ke key qg_live_ sebelum dibuka ke pembeli.'
                : 'Koneksi berhasil! API Key live diterima, AutoGoPay PG siap digunakan.',
        });
    } catch (e: any) {
        return NextResponse.json({ success: false, message: e.message || 'Test koneksi gagal' });
    }
}

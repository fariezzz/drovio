import { NextRequest, NextResponse } from 'next/server';
import { checkSystemHealth } from '@/lib/media-service';
import { isAdminRequest } from '@/lib/admin-access';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const isAdmin = isAdminRequest(req);
  const force = isAdmin && req.nextUrl.searchParams.get('refresh') === 'true';
  const health = await checkSystemHealth(force, !isAdmin);

  return NextResponse.json(
    {
      success: true,
      data: health,
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      },
    }
  );
}

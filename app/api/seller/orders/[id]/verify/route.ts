import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await req.json();
    const roomNumber = await requireAuthenticatedRetailerRoom(
      req,
      body.room_number
    );
    const result = await getEngine().verifyHandover(
      id,
      roomNumber,
      body.letter
    );
    return NextResponse.json(result);
  } catch (err) {
    return jsonError(err);
  }
}

import { NextResponse } from 'next/server';

export async function POST() {
  return NextResponse.json(
    {
      error:
        'Receiver-side confirmation has been removed. Orders complete when the seller verifies the handover code.',
      code: 'INVALID_INPUT',
    },
    { status: 410 }
  );
}

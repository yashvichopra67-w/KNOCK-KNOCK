import type { BuyerOrderView } from '@/lib/engine/types';

export function normalizeWhatsAppPhoneDigits(
  rawPhone: string | null | undefined
): string | null {
  if (!rawPhone) return null;
  const digits = rawPhone.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 10) {
    return `91${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `91${digits.slice(1)}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits;
  }
  if (digits.length >= 10 && digits.length <= 15) {
    return digits;
  }
  return null;
}

export function buildRoomDeliveryWhatsAppMessage(
  orderView: BuyerOrderView
): string {
  const sellerGreeting = orderView.retailer_name?.trim()
    ? `Hi ${orderView.retailer_name.trim()},`
    : 'Hi,';
  const itemLines = orderView.items.map(
    (item) => `- ${item.product_name} x ${item.quantity} (₹${item.line_total_inr})`
  );
  const deliveryRoom = orderView.order.consumer_room?.trim()
    ? `Room ${orderView.order.consumer_room.trim()}`
    : 'my hostel room';

  return [
    `${sellerGreeting} I just placed a Knock Knock order (${orderView.order.id})!`,
    '',
    'Items:',
    ...itemLines,
    '',
    `Delivery Room: ${deliveryRoom}`,
    `Total Payable: ₹${orderView.order.total_payable_inr} (incl. ₹${orderView.order.delivery_fee_inr} Room-to-Room fee)`,
  ].join('\n');
}

export function buildRoomDeliveryWhatsAppUrl(
  orderView: BuyerOrderView
): string | null {
  const digits = normalizeWhatsAppPhoneDigits(orderView.retailer_phone);
  if (!digits) return null;
  const message = buildRoomDeliveryWhatsAppMessage(orderView);
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

export function buildCustomerWhatsAppUrl(params: {
  consumerPhone: string | null | undefined;
  orderId: string;
  consumerRoom?: string | null;
  totalPayableInr: number;
}): string | null {
  const digits = normalizeWhatsAppPhoneDigits(params.consumerPhone);
  if (!digits) return null;
  const locationText = params.consumerRoom?.trim()
    ? `Room ${params.consumerRoom.trim()}`
    : 'Self-Pickup';
  const msg = `Hi! Your Knock Knock order #${params.orderId.slice(-6)} (${locationText}, ₹${params.totalPayableInr}) has been accepted.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
}

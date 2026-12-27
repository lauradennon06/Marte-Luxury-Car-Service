export function formatPhoneNumber(phoneNumber) {
  const digits = phoneNumber.replace(/\D/g, "");
  if (!/^1?\d{10}$/.test(digits)) throw new Error("Invalid US phone number.");
  return digits.length === 10 ? `+1${digits}` : `+${digits}`;
}

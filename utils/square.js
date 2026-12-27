import { Client, Environment } from "square";
import { cardsEnabled, isStaging } from "#utils/staging";
import { formatPhoneNumber } from "#utils/phone";

const client = cardsEnabled ? new Client({
  environment: isStaging ? Environment.Sandbox : Environment.Production,
  bearerAuthCredentials: {
    accessToken: isStaging ? process.env.SQUARE_SANDBOX_ACCESS_TOKEN : process.env.SQUARE_ACCESS_TOKEN,
  },
  timeout: 8000,
}) : null;

export function getWebPaymentsConfig() {
  return {
    environment: isStaging ? "sandbox" : "production",
    applicationId: client ? (isStaging ? process.env.SQUARE_SANDBOX_APPLICATION_ID : process.env.SQUARE_APPLICATION_ID) : undefined,
    locationId: client ? (isStaging ? process.env.SQUARE_SANDBOX_LOCATION_ID : process.env.SQUARE_LOCATION_ID) : undefined,
  };
}

function customerProfile(ride) {
  if (isStaging) return { givenName: "Sandbox", familyName: "Rider" };
  return {
    givenName: ride.first_name.trim(),
    familyName: ride.last_name.trim(),
    phoneNumber: formatPhoneNumber(ride.phone_number),
    emailAddress: ride.email?.trim() || (ride.invoice_delivery === "email" ? ride.invoice_email?.trim() : undefined),
  };
}

// Expose only customer and card storage operations, never payments or invoices.
export async function verifiedSquare() {
  if (!client) return null;
  const { applicationId, locationId } = getWebPaymentsConfig();
  try {
    const { result: account } = await client.oAuthApi.retrieveTokenStatus();
    if (!account.merchantId || account.clientId !== applicationId) return null;
    const { result: { location } } = await client.locationsApi.retrieveLocation(locationId);
    if (location?.id !== locationId || location.status !== "ACTIVE" ||
        location.merchantId !== account.merchantId) return null;
  } catch {
    console.error("Square configuration validation unavailable.");
    return null;
  }
  return {
    async createCustomer(op, ride) {
      const { result: { customer } } = await client.customersApi.createCustomer({
        idempotencyKey: op.customer_idempotency_key,
        referenceId: op.id,
        ...customerProfile(ride),
      });
      if (!customer?.id || customer.referenceId !== op.id) throw new Error("Customer not verified");
      return customer.id;
    },
    async findCustomer(op) {
      const { result } = await client.customersApi.searchCustomers({
        query: { filter: { referenceId: { exact: op.id } } },
      });
      if (result.cursor || result.customers?.length !== 1) return null;
      const [customer] = result.customers;
      return customer.referenceId === op.id ? customer.id : null;
    },
    async createCard(op, sourceId) {
      const { result } = await client.cardsApi.createCard({
        idempotencyKey: op.card_idempotency_key, sourceId,
        card: { customerId: op.square_customer_id, referenceId: op.id },
      });
      return result.card;
    },
    async findCard(op) {
      const { result } = await client.cardsApi.listCards(undefined, op.square_customer_id, true, op.id);
      if (result.cursor || result.cards?.length !== 1) return null;
      return result.cards[0];
    },
  };
}

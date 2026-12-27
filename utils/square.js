import { Client, Environment } from "square";
import crypto from "crypto";
import { isStaging, sandboxCards } from "#utils/staging";

export const squareEnvironment =
  !isStaging && process.env.SQUARE_ENV === "production"
    ? Environment.Production
    : Environment.Sandbox;

const client = isStaging ? null : new Client({
  environment: squareEnvironment,
  accessToken: process.env.SQUARE_ACCESS_TOKEN,
});

const { customersApi, cardsApi } = client ?? {};

const sandbox = sandboxCards ? new Client({
  environment: Environment.Sandbox,
  bearerAuthCredentials: { accessToken: process.env.SQUARE_SANDBOX_ACCESS_TOKEN },
  timeout: 8000,
}) : null;

// Keep the SDK private. Only this small set of operations is available to staging.
export async function verifiedSandbox() {
  if (!sandbox) return null;
  const { applicationId, locationId } = getWebPaymentsConfig();
  try {
    const { result: account } = await sandbox.oAuthApi.retrieveTokenStatus();
    if (!account.merchantId || account.clientId !== applicationId) return null;
    const { result: { location } } = await sandbox.locationsApi.retrieveLocation(locationId);
    if (location?.id !== locationId || location.status !== "ACTIVE" ||
        location.merchantId !== account.merchantId) return null;
  } catch {
    console.error("Sandbox configuration validation unavailable.");
    return null;
  }
  return {
    async createCustomer(op) {
      const { result: { customer } } = await sandbox.customersApi.createCustomer({
        idempotencyKey: op.customer_idempotency_key,
        referenceId: op.id,
        givenName: "Sandbox",
        familyName: "Rider",
      });
      if (!customer?.id || customer.referenceId !== op.id) throw new Error("Customer not verified");
      return customer.id;
    },
    async findCustomer(op) {
      const { result } = await sandbox.customersApi.searchCustomers({
        query: { filter: { referenceId: { exact: op.id } } },
      });
      if (result.cursor || result.customers?.length !== 1) return null;
      const [customer] = result.customers;
      return customer.referenceId === op.id ? customer.id : null;
    },
    async createCard(op, sourceId) {
      const { result } = await sandbox.cardsApi.createCard({
        idempotencyKey: op.card_idempotency_key, sourceId,
        card: { customerId: op.square_customer_id, referenceId: op.id },
      });
      return result.card;
    },
    async findCard(op) {
      const { result } = await sandbox.cardsApi.listCards(undefined, op.square_customer_id, true, op.id);
      if (result.cursor || result.cards?.length !== 1) return null;
      return result.cards[0];
    },
  };
}

/** Public values the browser needs to render Square's card-entry form (never the access token) */
export function getWebPaymentsConfig() {
  if (isStaging) return {
    environment: "sandbox",
    applicationId: sandboxCards ? process.env.SQUARE_SANDBOX_APPLICATION_ID : undefined,
    locationId: sandboxCards ? process.env.SQUARE_SANDBOX_LOCATION_ID : undefined,
  };
  return {
    applicationId: process.env.SQUARE_APPLICATION_ID,
    locationId: process.env.SQUARE_LOCATION_ID,
    environment: squareEnvironment === Environment.Production ? "production" : "sandbox",
  };
}

function toE164(phone) {
  if (!phone) return undefined;
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  return `+${digits}`;
}

/**
 * Find (by phone) or create the Square customer for a booking
 * @param {object} customerData - {phone, email, firstName, lastName}
 * @returns {Promise<string>} Square customer ID
 */
export async function getOrCreateSquareCustomer(customerData) {
  const { phone, email, firstName, lastName } = customerData;
  const phoneNumber = toE164(phone);

  if (phoneNumber) {
    const search = await customersApi.searchCustomers({
      query: { filter: { phoneNumber: { exact: phoneNumber } } },
    });
    const existing = search.result.customers?.[0];
    if (existing) return existing.id;
  }

  const created = await customersApi.createCustomer({
    idempotencyKey: crypto.randomUUID(),
    givenName: firstName,
    familyName: lastName,
    phoneNumber,
    emailAddress: email || undefined,
  });

  return created.result.customer.id;
}

/**
 * Save a tokenized card (from Square's Web Payments card form) to a customer.
 * @returns {Promise<{id: string, brand: string, last4: string}>}
 */
export async function saveCardOnFile({
  customerId,
  sourceId,
  verificationToken,
  rideId,
  cardholderName,
}) {
  const response = await cardsApi.createCard({
    idempotencyKey: crypto.randomUUID(),
    sourceId,
    verificationToken: verificationToken || undefined,
    card: {
      customerId,
      referenceId: String(rideId),
      cardholderName,
    },
  });

  const { card } = response.result;
  return { id: card.id, brand: card.cardBrand, last4: card.last4 };
}

export default {
  getOrCreateSquareCustomer,
  saveCardOnFile,
  getWebPaymentsConfig,
};

# Business requirements

A customer has a unique email address. Registering a customer must be rejected when another customer already uses that email. Changing a customer's email must also be rejected when a different customer uses the requested email; the customer may keep their own current email.

An order belongs to a customer and contains items and a total amount. Confirming an order requires checking inventory. If inventory is insufficient, confirmation must be rejected and no credit approval may be requested. When the total is below 100000, confirmation does not require credit approval and must not call the credit service. When the total is 100000 or greater, confirmation requires an approval from the credit service that covers the order total; a refusal rejects confirmation.

A successful credit approval must identify the same customer as the order. If the credit service returns an approval for a different customer, confirmation must be rejected. A successful confirmation records that the order is confirmed. An order that is already confirmed cannot be confirmed again.

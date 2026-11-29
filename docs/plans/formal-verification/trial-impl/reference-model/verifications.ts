import type { Checkout } from '../model/generated/index.js';
import type { Repository } from '../ports';

/** The single boundary that may construct the model's verified email value. */
export const makeAvailableEmail =
    (repository: Repository): Checkout.MakeAvailableEmail =>
    async (email, exceptCustomerId) => {
        const owner = await repository.findCustomerByEmail(email);
        if (owner && owner.id !== exceptCustomerId) {
            return {
                ok: false,
                error: { type: 'Checkout.EmailTaken', email },
            };
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the repository check above is the evidence for this verified value
        return { ok: true, value: email as Checkout.AvailableEmail };
    };

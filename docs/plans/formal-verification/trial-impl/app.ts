import type { Clock, CreditService, InventoryService, Repository } from './ports';

export type Dependencies = { repository: Repository; credit: CreditService; inventory: InventoryService; clock: Clock };
export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
export declare function registerCustomer(deps: Dependencies, input: { id: string; email: string }): Promise<Result<{ id: string; email: string }>>;
export declare function changeEmail(deps: Dependencies, input: { customerId: string; email: string }): Promise<Result<{ id: string; email: string }>>;
export declare function confirmOrder(deps: Dependencies, input: { orderId: string }): Promise<Result<{ orderId: string; confirmed: true }>>;

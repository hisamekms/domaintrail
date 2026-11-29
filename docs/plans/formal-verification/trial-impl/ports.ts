export type Customer = { id: string; email: string };
export type Order = { id: string; customerId: string; items: readonly string[]; amount: number; confirmed: boolean };
export type CreditResult = { kind: 'approved'; customerId: string; amount: number; approvalId: string } | { kind: 'refused' };

export interface Repository {
    findCustomerByEmail(email: string): Promise<Customer | undefined>;
    findCustomerById(customerId: string): Promise<Customer | undefined>;
    saveCustomer(customer: Customer): Promise<void>;
    findOrderById(orderId: string): Promise<Order | undefined>;
    saveOrder(order: Order): Promise<void>;
}
export interface CreditService {
    requestApproval(customerId: string, amount: number): Promise<CreditResult>;
}
export interface InventoryService {
    hasStock(items: readonly string[]): Promise<boolean>;
}
export interface Clock {
    now(): Date;
}

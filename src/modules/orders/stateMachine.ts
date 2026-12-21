import type { UserRole } from '../../lib/jwt.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface TransitionRule {
  from: OrderStatus;
  to: OrderStatus;
  allowedRoles: UserRole[];
  requiresPayment?: boolean;
  requiresAssignedRider?: boolean;
}

const TRANSITIONS: TransitionRule[] = [
  {
    from: 'PLACED',
    to: 'ACCEPTED',
    allowedRoles: ['restaurant', 'admin'],
    requiresPayment: true,
  },
  {
    from: 'PLACED',
    to: 'CANCELLED',
    allowedRoles: ['customer', 'restaurant', 'admin'],
  },
  {
    from: 'ACCEPTED',
    to: 'READY',
    allowedRoles: ['restaurant', 'admin'],
  },
  {
    from: 'ACCEPTED',
    to: 'CANCELLED',
    allowedRoles: ['customer', 'restaurant', 'admin'],
  },
  {
    from: 'READY',
    to: 'PICKED_UP',
    allowedRoles: ['rider', 'admin'],
    requiresAssignedRider: true,
  },
  {
    from: 'READY',
    to: 'CANCELLED',
    allowedRoles: ['restaurant', 'admin'],
  },
  {
    from: 'PICKED_UP',
    to: 'DELIVERED',
    allowedRoles: ['rider', 'admin'],
    requiresAssignedRider: true,
  },
];

const TRANSITION_MAP = new Map<string, TransitionRule>(
  TRANSITIONS.map((rule) => [`${rule.from}->${rule.to}`, rule]),
);

export function getTransitionRule(from: OrderStatus, to: OrderStatus): TransitionRule | undefined {
  return TRANSITION_MAP.get(`${from}->${to}`);
}

export function getLegalNextStatuses(from: OrderStatus): OrderStatus[] {
  return TRANSITIONS.filter((t) => t.from === from).map((t) => t.to);
}

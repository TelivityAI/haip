/**
 * A reservation created by another system (a PMS client, a channel) carries the
 * caller's id in the booking's `externalConfirmation`, and the
 * (property, externalConfirmation, channelCode) unique index makes the create
 * idempotent. Two things make that usable from the staff REST:
 *  - reads (list and by id) return the booking's externalConfirmation, source
 *    and channelCode, so the caller can find what it created;
 *  - hitting the index is a 409, not an opaque 500.
 */
import { describe, it, expect, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { bookings } from '@telivityhaip/database';
import { ReservationService, isDuplicateExternalConfirmation } from './reservation.service';
import { DRIZZLE } from '../../database/database.module';
import { AvailabilityService } from './availability.service';
import { FolioService } from '../folio/folio.service';
import { RoomStatusService } from '../room/room-status.service';
import { PaymentService } from '../payment/payment.service';
import { WebhookService } from '../webhook/webhook.service';
import { AncillaryService } from '../ancillary/ancillary.service';
import { PolicyService } from '../policy/policy.service';
import { DepositSettlementService } from '../accounting/deposit-settlement.service';
import { RatePlanService } from '../rate-plan/rate-plan.service';

const PROPERTY = 'aaaaaaaa-0000-4000-a000-000000000001';
const ROOM_TYPE = 'rt-001';
const RATE_PLAN = 'rp-001';
// postgres.js (the driver here) names the index in `constraint_name`.
const DUPLICATE = { code: '23505', constraint_name: 'bookings_property_external_channel_unique' };

/** A Drizzle query builder stand-in: every method chains, awaiting resolves `rows`. */
function chain(rows: unknown[]) {
  const q: any = {};
  for (const m of ['from', 'leftJoin', 'innerJoin', 'where', 'limit', 'offset', 'orderBy', 'for']) {
    q[m] = vi.fn().mockReturnValue(q);
  }
  q.then = (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject);
  return q;
}

async function mkService(db: any) {
  const mod = await Test.createTestingModule({
    providers: [
      ReservationService,
      { provide: DRIZZLE, useValue: db },
      {
        provide: AvailabilityService,
        useValue: {
          searchAvailability: vi.fn().mockResolvedValue([
            { roomTypeId: ROOM_TYPE, date: '2026-07-01', available: 2 },
            { roomTypeId: ROOM_TYPE, date: '2026-07-02', available: 2 },
          ]),
        },
      },
      { provide: FolioService, useValue: {} },
      { provide: RoomStatusService, useValue: {} },
      { provide: PaymentService, useValue: {} },
      { provide: WebhookService, useValue: { emit: vi.fn() } },
      { provide: AncillaryService, useValue: {} },
      { provide: PolicyService, useValue: {} },
      { provide: DepositSettlementService, useValue: {} },
      { provide: RatePlanService, useValue: { assertSellable: vi.fn().mockResolvedValue(undefined) } },
    ],
  }).compile();
  return mod.get(ReservationService);
}

function dbForCreate(transaction: ReturnType<typeof vi.fn>) {
  return {
    select: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn()
          .mockResolvedValueOnce([{ id: 'g', isDnr: false }])
          .mockResolvedValueOnce([{ id: ROOM_TYPE }])
          .mockResolvedValueOnce([{ id: RATE_PLAN }]),
      }),
    })),
    transaction,
  };
}

const DTO = {
  propertyId: PROPERTY,
  roomTypeId: ROOM_TYPE,
  ratePlanId: RATE_PLAN,
  arrivalDate: '2026-07-01',
  departureDate: '2026-07-03',
  totalAmount: '300.00',
  currencyCode: 'BRL',
  guestId: 'g',
  source: 'agent',
  channelCode: 'cpidm',
  externalConfirmation: 'loc-42',
} as any;

describe('isDuplicateExternalConfirmation', () => {
  it('recognises the unique violation on the external-confirmation index, bare or wrapped', () => {
    expect(isDuplicateExternalConfirmation(DUPLICATE)).toBe(true);
    expect(isDuplicateExternalConfirmation({ message: 'Failed query', cause: DUPLICATE })).toBe(true);
    // node-postgres spells it `constraint`
    expect(isDuplicateExternalConfirmation({ code: '23505', constraint: DUPLICATE.constraint_name })).toBe(true);
  });

  it('does not take another unique index or another error for it', () => {
    expect(isDuplicateExternalConfirmation({ code: '23505', constraint_name: 'bookings_confirmation_number_unique' })).toBe(false);
    expect(isDuplicateExternalConfirmation({ code: '23503', constraint_name: DUPLICATE.constraint_name })).toBe(false);
    expect(isDuplicateExternalConfirmation(undefined)).toBe(false);
  });
});

describe('ReservationService.create — duplicate externalConfirmation', () => {
  it('answers 409 when the booking already exists for that channel', async () => {
    const svc = await mkService(dbForCreate(vi.fn().mockRejectedValue({ message: 'Failed query', cause: DUPLICATE })));
    await expect(svc.create(DTO)).rejects.toBeInstanceOf(ConflictException);
    await expect(
      (await mkService(dbForCreate(vi.fn().mockRejectedValue(DUPLICATE)))).create(DTO),
    ).rejects.toThrow(/loc-42.*cpidm/);
  });

  it('lets any other failure through unchanged', async () => {
    const boom = new Error('connection reset');
    const svc = await mkService(dbForCreate(vi.fn().mockRejectedValue(boom)));
    await expect(svc.create(DTO)).rejects.toBe(boom);
  });
});

describe('reservation reads carry the booking origin', () => {
  it('list returns externalConfirmation, source and channelCode of the booking', async () => {
    const row = {
      reservation: { id: 'res-1', propertyId: PROPERTY, status: 'pending' },
      guestFirstName: 'Ana', guestLastName: 'Souza', guestVipLevel: null, guestLoyaltyNumber: null,
      roomNumber: null, roomTypeName: 'Standard', ratePlanName: 'BAR',
      confirmationNumber: 'HAIP-1', externalConfirmation: 'loc-42', source: 'agent', channelCode: 'cpidm',
    };
    const select = vi.fn()
      .mockReturnValueOnce(chain([row]))
      .mockReturnValueOnce(chain([{ count: 1 }]));
    const svc = await mkService({ select });
    const out = await svc.list({ propertyId: PROPERTY } as any);
    const projection = select.mock.calls[0]![0];
    expect(projection.externalConfirmation).toBe(bookings.externalConfirmation);
    expect(projection.source).toBe(bookings.source);
    expect(projection.channelCode).toBe(bookings.channelCode);
    expect(out.data[0]).toMatchObject({
      id: 'res-1', externalConfirmation: 'loc-42', source: 'agent', channelCode: 'cpidm',
    });
  });

  it('a reservation without a booking match reads null, not undefined', async () => {
    const select = vi.fn()
      .mockReturnValueOnce(chain([{ reservation: { id: 'res-2' } }]))
      .mockReturnValueOnce(chain([{ count: 1 }]));
    const out = await (await mkService({ select })).list({ propertyId: PROPERTY } as any);
    expect(out.data[0]).toMatchObject({ externalConfirmation: null, source: null, channelCode: null });
  });

  it('read by id returns them too', async () => {
    const select = vi.fn().mockReturnValueOnce(chain([{
      reservation: { id: 'res-1' }, guest: null, roomType: null, ratePlan: null, room: null,
      confirmationNumber: 'HAIP-1', externalConfirmation: 'loc-42', source: 'agent', channelCode: 'cpidm',
    }]));
    const svc = await mkService({ select });
    const out: any = await svc.findById('res-1', PROPERTY);
    const projection = select.mock.calls[0]![0];
    expect(projection.externalConfirmation).toBe(bookings.externalConfirmation);
    expect(out).toMatchObject({ externalConfirmation: 'loc-42', source: 'agent', channelCode: 'cpidm' });
  });
});

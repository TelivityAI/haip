import { Injectable, Inject, NotFoundException } from '@nestjs/common';
import { eq, ilike, or, and, sql, inArray, desc } from 'drizzle-orm';
import {
  guests,
  reservations,
  reservationGuests,
  folios,
  charges,
  payments,
  auditLogs,
  bookings,
  rooms,
} from '@telivityhaip/database';
import { DRIZZLE } from '../../database/database.module';
import { actorFields, type AuditActor } from '../../common/audit/audit-actor';
import { CreateGuestDto } from './dto/create-guest.dto';
import { UpdateGuestDto } from './dto/update-guest.dto';
import { SearchGuestsDto } from './dto/search-guests.dto';
import { buildZip } from './zip-store';

export type GuestExportBundle = {
  filename: string;
  mimeType: string;
  buffer: Buffer;
  payload: Record<string, unknown>;
};

/**
 * GuestService
 *
 * Multi-tenancy note: guests are cross-property by design (one person may stay
 * at multiple hotels), but API access MUST verify a reservation link at the
 * requesting property — otherwise staff at hotel A can read/modify guest PII
 * belonging to hotel B's customers. Every read/update/delete is scoped by
 * "has this guest at least one reservation at `propertyId`?".
 *
 * The one exception is `create()`: a brand-new walk-in has no reservation yet,
 * so creation is NOT scoped by an existing link. The caller still passes its
 * own `propertyId` for audit purposes. Callers that need "find existing guest
 * by email before creating" should expose a dedicated lookup rather than
 * searching unscoped.
 */
@Injectable()
export class GuestService {
  constructor(@Inject(DRIZZLE) private readonly db: any) {}

  /**
   * Verify that a guest has at least one reservation at the given property.
   * Throws NotFoundException if they don't — identical response to "no such
   * guest" to avoid leaking cross-property existence.
   */
  private async assertGuestAtProperty(guestId: string, propertyId: string): Promise<void> {
    // Primary guest on a reservation OR named accompanying occupant.
    const [asPrimary, asOccupant] = await Promise.all([
      this.db
        .select({ id: reservations.id })
        .from(reservations)
        .where(
          and(
            eq(reservations.guestId, guestId),
            eq(reservations.propertyId, propertyId),
          ),
        )
        .limit(1),
      this.db
        .select({ id: reservationGuests.id })
        .from(reservationGuests)
        .where(
          and(
            eq(reservationGuests.guestId, guestId),
            eq(reservationGuests.propertyId, propertyId),
          ),
        )
        .limit(1),
    ]);
    if (!asPrimary.length && !asOccupant.length) {
      throw new NotFoundException(`Guest ${guestId} not found`);
    }
  }

  async create(dto: CreateGuestDto, tx?: any) {
    const db = tx ?? this.db;
    const values: Record<string, unknown> = { ...dto };
    if (dto.gdprConsentMarketing) {
      values['gdprConsentDate'] = new Date();
    }
    if (dto.dateOfBirth) {
      const parsed = new Date(dto.dateOfBirth);
      values['dateOfBirth'] = isNaN(parsed.getTime()) ? null : parsed;
    }
    if (dto.idExpiry) {
      const parsed = new Date(dto.idExpiry);
      values['idExpiry'] = isNaN(parsed.getTime()) ? null : parsed;
    }
    const [guest] = await db.insert(guests).values(values).returning();
    return guest;
  }

  async findById(id: string, propertyId: string) {
    await this.assertGuestAtProperty(id, propertyId);
    const [guest] = await this.db
      .select()
      .from(guests)
      .where(eq(guests.id, id));
    if (!guest) {
      throw new NotFoundException(`Guest ${id} not found`);
    }
    // Bug 4: after GDPR erasure, treat the guest as not found. Booking history
    // remains but the profile is tombstoned — returning anonymized PII here
    // would leak the fact that the user once existed (and the decision we made).
    if (guest.isDeleted) {
      throw new NotFoundException(`Guest ${id} not found`);
    }
    return guest;
  }

  async findStays(id: string, propertyId: string) {
    await this.assertGuestAtProperty(id, propertyId);

    const [guest] = await this.db
      .select({ isDeleted: guests.isDeleted })
      .from(guests)
      .where(eq(guests.id, id));
    if (!guest || guest.isDeleted) {
      throw new NotFoundException(`Guest ${id} not found`);
    }

    const rows = await this.db
      .select({
        id: reservations.id,
        bookingId: reservations.bookingId,
        confirmationNumber: bookings.confirmationNumber,
        arrivalDate: reservations.arrivalDate,
        departureDate: reservations.departureDate,
        nights: reservations.nights,
        status: reservations.status,
        roomId: reservations.roomId,
        roomNumber: rooms.number,
        totalAmount: reservations.totalAmount,
        currencyCode: reservations.currencyCode,
        createdAt: reservations.createdAt,
      })
      .from(reservations)
      .innerJoin(
        bookings,
        and(
          eq(reservations.bookingId, bookings.id),
          eq(bookings.propertyId, propertyId),
        ),
      )
      .leftJoin(
        rooms,
        and(
          eq(reservations.roomId, rooms.id),
          eq(rooms.propertyId, propertyId),
        ),
      )
      .where(
        and(
          eq(reservations.propertyId, propertyId),
          or(
            eq(reservations.guestId, id),
            inArray(
              reservations.id,
              this.db
                .select({ reservationId: reservationGuests.reservationId })
                .from(reservationGuests)
                .where(
                  and(
                    eq(reservationGuests.guestId, id),
                    eq(reservationGuests.propertyId, propertyId),
                  ),
                ),
            ),
          ),
        ),
      )
      .orderBy(desc(reservations.arrivalDate));

    return rows;
  }

  async update(id: string, propertyId: string, dto: UpdateGuestDto) {
    await this.assertGuestAtProperty(id, propertyId);
    // Bug 4: once erased, treat the row as gone.
    const [existing] = await this.db
      .select({ isDeleted: guests.isDeleted })
      .from(guests)
      .where(eq(guests.id, id));
    if (existing?.isDeleted) {
      throw new NotFoundException(`Guest ${id} not found`);
    }
    const values: Record<string, unknown> = { ...dto, updatedAt: new Date() };
    if (dto.dateOfBirth !== undefined) {
      if (dto.dateOfBirth) {
        const parsed = new Date(dto.dateOfBirth);
        values['dateOfBirth'] = isNaN(parsed.getTime()) ? null : parsed;
      } else {
        values['dateOfBirth'] = null;
      }
    }
    if (dto.idExpiry !== undefined) {
      if (dto.idExpiry) {
        const parsed = new Date(dto.idExpiry);
        values['idExpiry'] = isNaN(parsed.getTime()) ? null : parsed;
      } else {
        values['idExpiry'] = null;
      }
    }
    if (dto.isDnr === true && !dto.dnrReason) {
      // Keep existing reason if not provided
    }
    if (dto.isDnr === true) {
      values['dnrDate'] = new Date();
    }
    if (dto.isDnr === false) {
      values['dnrReason'] = null;
      values['dnrDate'] = null;
    }
    if (dto.gdprConsentMarketing !== undefined) {
      values['gdprConsentDate'] = dto.gdprConsentMarketing ? new Date() : null;
    }

    const [guest] = await this.db
      .update(guests)
      .set(values)
      .where(eq(guests.id, id))
      .returning();
    if (!guest) {
      throw new NotFoundException(`Guest ${id} not found`);
    }
    return guest;
  }

  async exportGuestData(
    id: string,
    propertyId: string,
    actor?: AuditActor,
  ): Promise<GuestExportBundle> {
    const guest = await this.findById(id, propertyId);

    const primaryStays = await this.db
      .select()
      .from(reservations)
      .where(and(eq(reservations.guestId, id), eq(reservations.propertyId, propertyId)));

    const occupantLinks = await this.db
      .select({ reservationId: reservationGuests.reservationId })
      .from(reservationGuests)
      .where(
        and(eq(reservationGuests.guestId, id), eq(reservationGuests.propertyId, propertyId)),
      );

    const occupantIds = occupantLinks
      .map((r: { reservationId: string }) => r.reservationId)
      .filter((rid: string) => !primaryStays.some((s: { id: string }) => s.id === rid));

    let occupantStays: Record<string, unknown>[] = [];
    if (occupantIds.length > 0) {
      occupantStays = await this.db
        .select()
        .from(reservations)
        .where(
          and(eq(reservations.propertyId, propertyId), inArray(reservations.id, occupantIds)),
        );
    }

    const stays = [...primaryStays, ...occupantStays] as Record<string, unknown>[];

    const folioRows = await this.db
      .select()
      .from(folios)
      .where(and(eq(folios.propertyId, propertyId), eq(folios.guestId, id)));

    const folioIds = folioRows.map((f: { id: string }) => f.id);
    let chargeRows: Record<string, unknown>[] = [];
    let paymentRows: Record<string, unknown>[] = [];
    if (folioIds.length > 0) {
      chargeRows = await this.db
        .select()
        .from(charges)
        .where(and(eq(charges.propertyId, propertyId), inArray(charges.folioId, folioIds)));
      paymentRows = await this.db
        .select()
        .from(payments)
        .where(and(eq(payments.propertyId, propertyId), inArray(payments.folioId, folioIds)));
    }

    const foliosOut = folioRows.map((f: Record<string, unknown>) => ({
      ...f,
      charges: chargeRows.filter((c) => c['folioId'] === f['id']),
      payments: paymentRows.filter((p) => p['folioId'] === f['id']),
    }));

    const reservationIdDocuments = stays
      .filter((s) => s['guestIdDocument'] != null || s['registrationData'] != null)
      .map((s) => ({
        reservationId: s['id'],
        guestIdDocument: s['guestIdDocument'] ?? null,
        registrationData: s['registrationData'] ?? null,
        registrationSubmittedAt: s['registrationSubmittedAt'] ?? null,
      }));

    const registrationSignatures = stays
      .map((s) => {
        const rd = (s['registrationData'] ?? {}) as Record<string, unknown>;
        const sig = rd['signature'];
        if (!sig || typeof sig !== 'object') return null;
        return {
          reservationId: s['id'],
          ...(sig as Record<string, unknown>),
        };
      })
      .filter(Boolean);

    const registrationSigned = stays
      .filter((s) => s['registrationSignedAt'] != null)
      .map((s) => ({
        reservationId: s['id'],
        registrationSignedAt: s['registrationSignedAt'],
      }));

    let bookingRequestConsents: Record<string, unknown>[] = [];
    if (guest.email && typeof this.db.execute === 'function') {
      try {
        const br = await this.db.execute(sql`
          SELECT id, consent_text, consent_version, consented_at, created_at
          FROM booking_requests
          WHERE property_id = ${propertyId}::uuid
            AND lower(guest_email) = lower(${guest.email})
            AND consented_at IS NOT NULL
          ORDER BY consented_at ASC
        `);
        bookingRequestConsents = (br?.rows ?? br ?? []) as Record<string, unknown>[];
      } catch {
        bookingRequestConsents = [];
      }
    }

    const payload: Record<string, unknown> = {
      exportedAt: new Date().toISOString(),
      propertyId,
      guestId: id,
      profile: { ...guest },
      stays,
      folios: foliosOut,
      documents: {
        idType: guest.idType ?? null,
        idNumber: guest.idNumber ?? null,
        idCountry: guest.idCountry ?? null,
        idExpiry: guest.idExpiry ?? null,
        registrationData: guest.registrationData ?? null,
        reservationIdDocuments,
        registrationSignatures,
      },
      consents: {
        gdprConsentMarketing: guest.gdprConsentMarketing ?? false,
        gdprConsentDate: guest.gdprConsentDate ?? null,
        registrationSigned,
        bookingRequestConsents,
      },
    };

    await this.db.insert(auditLogs).values({
      propertyId,
      action: 'export',
      entityType: 'guest',
      entityId: id,
      description: 'gdpr_export',
      newValue: {
        stayCount: stays.length,
        folioCount: foliosOut.length,
        format: 'zip',
      },
      ...actorFields(actor),
    });

    const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
    const zipBuf = buildZip([{ name: 'guest-export.json', data: jsonBuf }]);
    const safeName = `${String(guest.lastName || 'guest').replace(/[^\w.-]+/g, '_')}_${id.slice(0, 8)}`;
    return {
      filename: `guest-export-${safeName}.zip`,
      mimeType: 'application/zip',
      buffer: zipBuf,
      payload,
    };
  }

  async delete(id: string, propertyId: string, actor?: AuditActor) {
    // Bug 4: GDPR right-to-erasure. Hard DELETE fails on FK constraints from
    // bookings.guest_id / reservations.guest_id (operational/legal retention
    // requires we keep stay history). Instead, anonymize PII in place and
    // flip isDeleted. findById/update below treat isDeleted=true as 404.
    await this.assertGuestAtProperty(id, propertyId);

    const now = new Date();
    const [anonymized] = await this.db
      .update(guests)
      .set({
        email: `anon+${id}@deleted.local`,
        firstName: 'Deleted',
        lastName: 'User',
        phone: null,
        dateOfBirth: null,
        idType: null,
        idNumber: null,
        idCountry: null,
        idExpiry: null,
        nationality: null,
        gender: null,
        profession: null,
        taxId: null,
        registrationData: null,
        addressLine1: null,
        addressLine2: null,
        city: null,
        stateProvince: null,
        postalCode: null,
        countryCode: null,
        companyName: null,
        loyaltyNumber: null,
        notes: null,
        preferences: {},
        dnrReason: null,
        gdprConsentMarketing: false,
        gdprConsentDate: null,
        isDeleted: true,
        deletedAt: now,
        updatedAt: now,
      })
      .where(eq(guests.id, id))
      .returning();

    if (!anonymized) {
      throw new NotFoundException(`Guest ${id} not found`);
    }

    // Write an audit log WITHOUT the previous PII — including it would defeat
    // the erasure. Record just that the erasure happened, who, and why.
    await this.db.insert(auditLogs).values({
      propertyId,
      action: 'delete',
      entityType: 'guest',
      entityId: id,
      description: 'gdpr_erasure',
      ...actorFields(actor),
    });

    return { deleted: true };
  }

  async search(propertyId: string, dto: SearchGuestsDto) {
    // Scope to guests with ≥1 reservation at this property.
    // Subquery: distinct guest_id from reservations where property_id = $1.
    // Bug 4: also exclude GDPR-erased guests from search results.
    // Guests linked as reservation primary OR as named accompanying occupants.
    const conditions: any[] = [
      eq(guests.isDeleted, false),
      or(
        inArray(
          guests.id,
          this.db
            .select({ guestId: reservations.guestId })
            .from(reservations)
            .where(eq(reservations.propertyId, propertyId)),
        ),
        inArray(
          guests.id,
          this.db
            .select({ guestId: reservationGuests.guestId })
            .from(reservationGuests)
            .where(eq(reservationGuests.propertyId, propertyId)),
        ),
      ),
    ];

    if (dto.search) {
      const pattern = `%${dto.search}%`;
      conditions.push(
        or(
          ilike(guests.firstName, pattern),
          ilike(guests.lastName, pattern),
          ilike(guests.email, pattern),
          ilike(guests.phone, pattern),
          ilike(guests.taxId, pattern),
          ilike(guests.idNumber, pattern),
          ilike(guests.loyaltyNumber, pattern),
        ),
      );
    }

    if (dto.loyaltyNumber) {
      conditions.push(eq(guests.loyaltyNumber, dto.loyaltyNumber));
    }

    if (dto.vipLevel) {
      conditions.push(eq(guests.vipLevel, dto.vipLevel as any));
    }

    if (dto.isDnr !== undefined) {
      conditions.push(eq(guests.isDnr, dto.isDnr));
    }

    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;
    const offset = (page - 1) * limit;

    const whereClause = and(...conditions);

    const [data, countResult] = await Promise.all([
      this.db
        .select()
        .from(guests)
        .where(whereClause)
        .limit(limit)
        .offset(offset)
        .orderBy(guests.lastName, guests.firstName),
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(guests)
        .where(whereClause),
    ]);

    return {
      data,
      total: Number(countResult[0]?.count ?? 0),
      page,
      limit,
    };
  }
}

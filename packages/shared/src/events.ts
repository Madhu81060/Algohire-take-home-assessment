export interface EventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  occurredAt: string;
  producer: string;
  correlationId: string;
  aggregateId: string;
  payload: T;
}

export const EVENT_TYPES = {
  APPLICATION_FEE_PAID: 'ApplicationFeePaid',
  CANDIDATE_PHOTO_UPDATED: 'CandidatePhotoUpdated',
  ALLOCATION_COMPLETED: 'AllocationCompleted',
  CENTRE_CANCELLED: 'CentreCancelled',
  CANDIDATE_REALLOCATED: 'CandidateReallocated',
  ADMIT_CARD_ISSUED: 'AdmitCardIssued',
  ADMIT_CARD_REVOKED: 'AdmitCardRevoked',
  ATTENDANCE_SYNCED: 'AttendanceSynced',
  SHEET_UPLOADED: 'SheetUploaded',
  SHEET_FLAGGED_FOR_REVIEW: 'SheetFlaggedForReview',
  SHEET_CORRUPT_ALERT: 'SheetCorruptAlert',
  SHEET_SCORED: 'SheetScored',
  REVISED_KEY_PUBLISHED: 'RevisedKeyPublished',
  OBJECTION_RESOLVED: 'ObjectionResolved',
  NORMALISATION_COMPLETED: 'NormalisationCompleted',
  RESULT_PUBLISHED: 'ResultPublished',
  RESULT_REVISION_PUBLISHED: 'ResultRevisionPublished',
  NOTIFICATION_SENT: 'NotificationSent',
} as const;

/**
 * Scenario 17: Schema evolution / Event Versioning.
 * Supports side-by-side v1 and v2 producers & consumers for ApplicationFeePaid.
 *
 * v1 shape: { candidateId, applicationId, amountInr, paymentId, paidAt }
 * v2 shape: { candidateId, applicationId, amountInr, paymentId, paidAt, feeWaived, reconciliationSource, gatewayRef }
 */
export interface ApplicationFeePaidV1 {
  candidateId: string;
  applicationId: string;
  amountInr: number;
  paymentId: string;
  paidAt: string;
}

export interface ApplicationFeePaidV2 extends ApplicationFeePaidV1 {
  feeWaived: boolean;
  reconciliationSource: 'WEBHOOK' | 'STATUS_QUERY' | 'WAIVER' | 'LEGACY_V1';
  gatewayRef: string;
}

export function upcastApplicationFeePaidToV2(event: EventEnvelope<Record<string, unknown>>): EventEnvelope<ApplicationFeePaidV2> {
  if (event.schemaVersion >= 2) {
    return event as unknown as EventEnvelope<ApplicationFeePaidV2>;
  }
  const p = event.payload;
  const amountInr = Number(p.amountInr ?? 500);
  return {
    ...event,
    schemaVersion: 2,
    payload: {
      candidateId: String(p.candidateId),
      applicationId: String(p.applicationId),
      amountInr,
      paymentId: String(p.paymentId),
      paidAt: String(p.paidAt || event.occurredAt),
      feeWaived: amountInr === 0,
      reconciliationSource: 'LEGACY_V1',
      gatewayRef: String(p.paymentId),
    },
  };
}

export function downcastApplicationFeePaidToV1(event: EventEnvelope<Record<string, unknown>>): EventEnvelope<ApplicationFeePaidV1> {
  const p = event.payload;
  return {
    ...event,
    schemaVersion: 1,
    payload: {
      candidateId: String(p.candidateId),
      applicationId: String(p.applicationId),
      amountInr: Number(p.amountInr ?? 0),
      paymentId: String(p.paymentId),
      paidAt: String(p.paidAt || event.occurredAt),
    },
  };
}

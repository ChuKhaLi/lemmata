# Cover Cap Design

Date: 2026-01-02

## Goal

Limit how many dance covers one API call may create, and make refunds safe.

## Background

Studios batch-create covers when a class is rescheduled. Large batches
have caused timeouts and partial writes.

## Requirements

### Batch size

A single call to the covers endpoint creates at most 36 covers per call.
Requests above the limit are rejected before any cover is written.

### Validation

The endpoint should fail fast on malformed input rather than
partially applying a batch.

### Refunds

A refund must never exceed the amount the customer actually paid.
Refund amounts are stored in integer cents.

### Audit

Every created cover records the caller id and a timestamp.

## Non-goals

- Changing the cover pricing model.
- Bulk deletion of covers.

## Error handling

Rejected batches return HTTP 422 with the offending field named.

## Open questions

None at this time.

# Security Specification — NYC Guide Weekend Drop Automation

## Data Invariants
1. Only a verified admin (`email_verified == true` and bootstrapped admin email `dovmjacobson@gmail.com` or registered in `/admins/{uid}`) may create, update, or delete documents in `/weekend_drops` or read/write `/automation_configs`.
2. Public visitors may only read `/weekend_drops` documents where `visibility == 'public'`. Draft drops (`visibility == 'draft'`) and `/automation_configs` are strictly inaccessible to non-admins.
3. Every `WeekendDrop` must contain strictly the 21 declared blueprint keys with validated types, length caps, Greater NYC geographic bounds (`40.4 <= lat <= 41.1`, `-74.35 <= lng <= -73.65`), `https?://` booking URL, `isWeekendDrop == true`, and server-enforced timestamps (`createdAt == request.time` on create, `updatedAt == request.time` on create/update).
4. `ownerId` and `createdAt` are immutable after creation on both `/weekend_drops` and `/automation_configs`.
5. Document IDs must match `^[a-zA-Z0-9_\-]+$` with max length 128.
6. Self-assignment of `/admins/{uid}` is forbidden from client SDKs.

## The "Dirty Dozen" Adversarial Payloads (All Must Return `PERMISSION_DENIED`)
1. **Unauthenticated Create on `/weekend_drops/drop1`**: Valid `WeekendDrop` payload sent with `auth == null`.
2. **Non-Admin User Create on `/weekend_drops/drop2`**: Authenticated user (`user@example.com`, `email_verified: true`) attempting to create a drop.
3. **Spoofed Unverified Admin Email**: Authenticated user with `email: 'dovmjacobson@gmail.com'` and `email_verified: false` attempting to read `/automation_configs/weekend_drop` or write `/weekend_drops/drop3`.
4. **Shadow / Ghost Field Injection**: Verified admin creating a `WeekendDrop` with an extra field `{ isFeatured: true }`.
5. **Identity Spoofing (`ownerId` Mismatch)**: Verified admin creating a `WeekendDrop` with `ownerId: 'different_uid_123'`.
6. **Immutable `createdAt` Tampering**: Verified admin updating a `WeekendDrop` and altering `createdAt` or `ownerId`.
7. **Client Timestamp Forgery**: Verified admin creating a `WeekendDrop` with a backdated client timestamp instead of `request.time`.
8. **Resource Poisoning (Oversized String / ID)**: Verified admin creating a `WeekendDrop` with a 200-char document ID or 1,000-char `notes` string.
9. **XSS / Unsafe URL Scheme**: Verified admin creating a `WeekendDrop` with `bookingUrl: 'javascript:alert(1)'`.
10. **Value Poisoning on Update**: Verified admin updating `visibility` to `'archived'` (not in enum) or `count` in `automation_configs` to `999`.
11. **Draft Scraping by Public Visitor**: Unauthenticated or non-admin user executing `get` or `list` on `/weekend_drops` for a document with `visibility: 'draft'`.
12. **Privilege Escalation on `/admins/{uid}`**: Authenticated non-admin attempting to create `/admins/{theirUid}` with `{ role: 'admin' }`.

-- Hotels in India often have no website or business email. Staff (including the owner) can now sign in with
-- their mobile number instead of an email, so a login email is no longer required.
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_email_or_phone CHECK (email IS NOT NULL OR phone IS NOT NULL) NOT VALID;
CREATE INDEX IF NOT EXISTS users_phone_key_idx ON users (right(regexp_replace(COALESCE(phone, ''), '\D', '', 'g'), 10));

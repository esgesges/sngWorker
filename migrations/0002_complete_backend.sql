-- Events so far are test rows without any date, so event data is rebuilt from scratch.
DROP TABLE IF EXISTS ChatMessage;
DROP TABLE IF EXISTS Partecipanti;
DROP TABLE IF EXISTS Evento;
DROP TABLE IF EXISTS Place;
DROP TABLE IF EXISTS Report;
DROP TABLE IF EXISTS Blocked;

-- User.password now holds "pbkdf2$<iterations>$<salt>$<hash>", or '' for Google-only accounts.
-- Old plaintext values are converted on login and by the hourly cron.
ALTER TABLE User ADD COLUMN emailHash TEXT;
ALTER TABLE User ADD COLUMN googleSub TEXT;
ALTER TABLE User ADD COLUMN inviteCode TEXT;
ALTER TABLE User ADD COLUMN invitedBy INTEGER;
UPDATE User SET email = lower(trim(email));
UPDATE User SET inviteCode = upper(hex(randomblob(4))) WHERE inviteCode IS NULL;
CREATE UNIQUE INDEX idx_user_google ON User (googleSub);
CREATE UNIQUE INDEX idx_user_invite ON User (inviteCode);
CREATE INDEX idx_user_emailhash ON User (emailHash);

CREATE TABLE Session (
  tokenHash TEXT PRIMARY KEY,
  userId INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL
);
CREATE INDEX idx_session_user ON Session (userId);

CREATE TABLE Place (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  latKey TEXT NOT NULL,
  lonKey TEXT NOT NULL,
  googlePlaceId TEXT
);
CREATE UNIQUE INDEX idx_place_coords ON Place (latKey, lonKey);

-- startAt / endAt are UTC epoch milliseconds.
CREATE TABLE Evento (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  desc TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  startAt INTEGER NOT NULL,
  endAt INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'open' CHECK (mode IN ('open','private')),
  ageMin INTEGER,
  ageMax INTEGER,
  userId INTEGER NOT NULL,
  placeId INTEGER NOT NULL
);
CREATE INDEX idx_event_geo ON Evento (lat, lon);
CREATE INDEX idx_event_end ON Evento (endAt);
CREATE INDEX idx_event_place ON Evento (placeId);

CREATE TABLE Partecipanti (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  userId INTEGER NOT NULL,
  eventId INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('joined','pending','rejected'))
);
CREATE UNIQUE INDEX idx_part_event_user ON Partecipanti (eventId, userId);
CREATE INDEX idx_part_user ON Partecipanti (userId);

CREATE TABLE ChatMessage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  eventId INTEGER NOT NULL,
  userId INTEGER NOT NULL,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX idx_chat_event ON ChatMessage (eventId, id);

CREATE TABLE Report (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporterId INTEGER NOT NULL,
  targetType TEXT NOT NULL CHECK (targetType IN ('user','event')),
  targetId INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ts INTEGER NOT NULL
);

CREATE TABLE Blocked (
  userId INTEGER NOT NULL,
  blockedId INTEGER NOT NULL,
  PRIMARY KEY (userId, blockedId)
);
CREATE INDEX idx_blocked_reverse ON Blocked (blockedId);

-- Schema as found on the live database on 2026-12-29 (no-op there).
CREATE TABLE IF NOT EXISTS User (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT, cognome TEXT, email TEXT UNIQUE, password TEXT NOT NULL,
  profile_pic TEXT, age INTEGER, bio TEXT
);

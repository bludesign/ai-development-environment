CREATE TABLE "AppearancePreference" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "pureBlack" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "AppearancePreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

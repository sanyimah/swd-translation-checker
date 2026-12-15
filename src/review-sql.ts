// ReviewDesk's SQL Server schema v1. Use the same transaction lock as the BFF.
const begin = `
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRANSACTION;
DECLARE @lockResult int;
EXEC @lockResult = sys.sp_getapplock @Resource = 'ERDMS.TranslationStore',
  @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 15000;
IF @lockResult < 0 THROW 50001, 'ReviewDesk lock timeout.', 1;
IF NOT EXISTS (SELECT 1 FROM erdms_translation_schema WHERE version_number = 1)
  THROW 50002, 'Unsupported ReviewDesk schema.', 1;
`;
const authorize = `
IF NOT EXISTS (SELECT 1 FROM registered_applications
  WHERE app_id = @appId AND token_hash = CONVERT(binary(32), @digest, 2))
  THROW 50003, 'ReviewDesk application credential mismatch.', 1;
`;

export const resolveApplication = `
SELECT TOP (2) app_id AS appId FROM registered_applications
WHERE token_hash = CONVERT(binary(32), @digest, 2);
`;

export const submitSources = begin + `
INSERT INTO registered_applications (app_id, name, token_hash)
SELECT @appId, @name, CONVERT(binary(32), @digest, 2)
WHERE @autoRegister = '1' AND NOT EXISTS (SELECT 1 FROM registered_applications WHERE app_id = @appId);
` + authorize + `
DECLARE @sources TABLE (
  hash binary(32) PRIMARY KEY, source_text nvarchar(2000), locations nvarchar(max), id bigint
);
INSERT INTO @sources (hash, source_text, locations)
SELECT HASHBYTES('SHA2_256', [key]), [key], locations
FROM OPENJSON(@snapshot) WITH ([key] nvarchar(2000), locations nvarchar(max) AS JSON);
IF NOT EXISTS (SELECT 1 FROM @sources) THROW 50004, 'Empty snapshot.', 1;

INSERT INTO strings (source_text)
SELECT source_text FROM @sources s WHERE NOT EXISTS (SELECT 1 FROM strings WHERE source_hash = s.hash);
UPDATE s SET id = t.id FROM @sources s JOIN strings t ON t.source_hash = s.hash;
UPDATE a SET status = 'active' FROM app_strings a JOIN @sources s ON a.string_id = s.id
WHERE a.app_id = @appId AND a.status = 'archived';
INSERT INTO app_strings (app_id, string_id)
SELECT @appId, s.id FROM @sources s
WHERE NOT EXISTS (SELECT 1 FROM app_strings WHERE app_id = @appId AND string_id = s.id);
IF @complete = '1'
  UPDATE app_strings SET status = 'archived'
  WHERE app_id = @appId AND status = 'active' AND string_id NOT IN (SELECT id FROM @sources);

DELETE c FROM app_source_context c JOIN @sources s ON s.id = c.string_id WHERE c.app_id = @appId;
INSERT INTO app_source_context (app_id, string_id, locations)
SELECT @appId, id, locations FROM @sources;

-- English sources are immediately visible in ReviewDesk. Never reset a review decision.
DECLARE @english TABLE (id bigint);
INSERT INTO translations (string_id, locale, value)
OUTPUT inserted.id INTO @english
SELECT s.id, 'en', s.source_text FROM @sources s
WHERE NOT EXISTS (SELECT 1 FROM translations t
  WHERE t.string_id = s.id AND t.locale = 'en' AND t.review_app_id = '' AND t.value_hash = s.hash);
INSERT INTO translation_reviews (translation_id, status) SELECT id, 'approved' FROM @english;

WITH ranked AS (
  SELECT t.id, t.string_id, t.locale,
    ROW_NUMBER() OVER (PARTITION BY t.string_id, t.locale ORDER BY
      CASE WHEN r.status = 'approved' THEN 0 ELSE 1 END, t.id) AS priority
  FROM translations t JOIN @sources s ON s.id = t.string_id
  JOIN translation_reviews r ON r.translation_id = t.id
  WHERE t.review_app_id = '' AND (r.status = 'approved' OR (t.locale <> 'en' AND r.status = 'pending'))
)
INSERT INTO app_translations (app_id, string_id, locale, translation_id)
SELECT @appId, p.string_id, p.locale, p.id FROM ranked p
WHERE p.priority = 1 AND NOT EXISTS (
  SELECT 1 FROM app_translations WHERE app_id = @appId AND string_id = p.string_id AND locale = p.locale
);
UPDATE application_activity SET last_source_sync = @now WHERE app_id = @appId;
IF @@ROWCOUNT = 0 INSERT INTO application_activity (app_id, last_source_sync) VALUES (@appId, @now);
COMMIT;
`;

export const saveDrafts = begin + authorize + `
DECLARE @pending TABLE (string_id bigint, locale nvarchar(20) COLLATE Latin1_General_100_BIN2,
  value nvarchar(max), translation_id bigint, PRIMARY KEY(string_id, locale));
INSERT INTO @pending
SELECT s.id, d.locale, d.value, existing.id
FROM OPENJSON(@drafts) WITH ([key] nvarchar(2000), locale nvarchar(20), value nvarchar(max)) d
JOIN strings s ON s.source_hash = HASHBYTES('SHA2_256', d.[key])
JOIN app_strings a ON a.string_id = s.id AND a.app_id = @appId AND a.status = 'active'
OUTER APPLY (
  SELECT TOP (1) t.id FROM translations t JOIN translation_reviews r ON r.translation_id = t.id
  WHERE t.string_id = s.id AND t.locale = d.locale AND t.review_app_id = ''
    AND r.status IN ('approved','pending')
  ORDER BY CASE WHEN r.status = 'approved' THEN 0 ELSE 1 END, t.id
) existing
WHERE NOT EXISTS (
  SELECT 1 FROM app_translations WHERE app_id = @appId AND string_id = s.id AND locale = d.locale
) AND NOT EXISTS (
  SELECT 1 FROM translations t WHERE t.string_id = s.id AND t.locale = d.locale
    AND t.review_app_id = '' AND t.value_hash = HASHBYTES('SHA2_256', d.value)
    AND existing.id IS NULL
);
DECLARE @new TABLE (id bigint, string_id bigint, locale nvarchar(20) COLLATE Latin1_General_100_BIN2);
INSERT INTO translations (string_id, locale, value)
OUTPUT inserted.id, inserted.string_id, inserted.locale INTO @new
SELECT string_id, locale, value FROM @pending WHERE translation_id IS NULL;
INSERT INTO translation_reviews (translation_id, status) SELECT id, 'pending' FROM @new;
INSERT INTO app_translations (app_id, string_id, locale, translation_id)
SELECT @appId, p.string_id, p.locale, COALESCE(p.translation_id, c.id)
FROM @pending p LEFT JOIN @new c ON c.string_id = p.string_id AND c.locale = p.locale;
COMMIT;
SELECT COUNT(*) AS created FROM @new;
`;

export const readReviews = begin + authorize + `
UPDATE application_activity SET last_catalog_fetch = @now WHERE app_id = @appId;
SELECT s.source_text AS [key], link.locale, r.status,
       CASE WHEN r.status = 'approved' THEN t.value END AS value
FROM app_translations link
JOIN app_strings a ON a.app_id = link.app_id AND a.string_id = link.string_id
JOIN strings s ON s.id = link.string_id
JOIN translations t ON t.id = link.translation_id
JOIN translation_reviews r ON r.translation_id = t.id
WHERE link.app_id = @appId AND a.status = 'active';
COMMIT;
`;

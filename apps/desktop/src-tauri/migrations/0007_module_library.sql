-- 原件引用独立于不可变的已存模组；解除引用不会改写历史包。
CREATE TABLE IF NOT EXISTS module_source_refs (
  module_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  original_json TEXT NOT NULL,
  PRIMARY KEY (module_id, source_key)
);
CREATE INDEX IF NOT EXISTS idx_module_source_refs_sha256 ON module_source_refs(sha256);

-- 同一提取视图兼顾迁移前数据与迁移后由 CLI 直接插入的包。
CREATE VIEW IF NOT EXISTS module_original_source_candidates AS
SELECT id AS module_id, CAST(revision AS TEXT) AS source_key,
       lower(json_extract(module_json, '$.extensions."org.coc-room.original-source.v1".sha256')) AS sha256,
       json_extract(module_json, '$.extensions."org.coc-room.original-source.v1"') AS original_json
FROM modules
WHERE CASE WHEN json_valid(module_json) THEN
  json_type(module_json, '$.extensions."org.coc-room.original-source.v1"') = 'object'
  AND json_extract(module_json, '$.extensions."org.coc-room.original-source.v1".mimeType') = 'application/pdf'
  AND json_type(module_json, '$.extensions."org.coc-room.original-source.v1".sha256') = 'text'
  AND length(json_extract(module_json, '$.extensions."org.coc-room.original-source.v1".sha256')) = 64
  AND lower(json_extract(module_json, '$.extensions."org.coc-room.original-source.v1".sha256')) NOT GLOB '*[^a-f0-9]*'
  ELSE 0 END;

INSERT OR IGNORE INTO module_source_refs(module_id, source_key, sha256, original_json)
SELECT module_id, source_key, sha256, original_json FROM module_original_source_candidates
WHERE NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'module_original_source_after_insert');

CREATE TRIGGER IF NOT EXISTS module_original_source_after_insert
AFTER INSERT ON modules
BEGIN
  INSERT OR IGNORE INTO module_source_refs(module_id, source_key, sha256, original_json)
  SELECT NEW.id, CAST(NEW.revision AS TEXT),
         lower(json_extract(NEW.module_json, '$.extensions."org.coc-room.original-source.v1".sha256')),
         json_extract(NEW.module_json, '$.extensions."org.coc-room.original-source.v1"')
  WHERE CASE WHEN json_valid(NEW.module_json) THEN
    json_type(NEW.module_json, '$.extensions."org.coc-room.original-source.v1"') = 'object'
    AND json_extract(NEW.module_json, '$.extensions."org.coc-room.original-source.v1".mimeType') = 'application/pdf'
    AND json_type(NEW.module_json, '$.extensions."org.coc-room.original-source.v1".sha256') = 'text'
    AND length(json_extract(NEW.module_json, '$.extensions."org.coc-room.original-source.v1".sha256')) = 64
    AND lower(json_extract(NEW.module_json, '$.extensions."org.coc-room.original-source.v1".sha256')) NOT GLOB '*[^a-f0-9]*'
    ELSE 0 END;
END;
DROP VIEW IF EXISTS module_original_source_candidates;

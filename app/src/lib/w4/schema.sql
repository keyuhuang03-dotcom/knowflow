-- W4-B.T01 图谱契约原型 DDL（SQLite 内存夹具 / 原型验证）
-- 正式 PostgreSQL + Prisma 映射见《W4-B.T01-数据模型与DDL.md》，本文件不执行正式迁移。
-- 原则：standard_* 为标准体系只读快照；asset/asset_node/personal_understanding 为个人资产；
-- 版本、节点、边、导入均按系统隔离，个人资产按 user_id 隔离。

PRAGMA foreign_keys = ON;

-- 角色仅用于原型权限夹具；正式系统复用现有 Account/User 与鉴权层。
CREATE TABLE IF NOT EXISTS app_user (
  id   TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin', 'readonly'))
);

-- RC2-B02 个人学科清单：只保存用户自己添加/选中的学科 key，不写入 knowledge_system / standard_node。
-- subject_key 可以是代码内置学科（math/english/politics/cs）或已有已发布目录的本地 subject_id；
-- 添加时允许尚无目录正文（显式未发布），但绝不生成或伪造官方标准内容。
-- is_selected 对每个用户至多一行为 1，由部分唯一索引保证。
CREATE TABLE IF NOT EXISTS user_subject (
  user_id     TEXT NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  subject_key TEXT NOT NULL,
  added_at    TEXT NOT NULL,
  is_selected INTEGER NOT NULL DEFAULT 0 CHECK (is_selected IN (0, 1)),
  PRIMARY KEY (user_id, subject_key),
  CHECK (length(trim(subject_key)) > 0),
  CHECK (length(subject_key) <= 128)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_subject_single_selected
  ON user_subject(user_id) WHERE is_selected = 1;

-- 学科映射（第三轮候选，W4-D21）：本地稳定 subject key（并作为 knowledge_system.subject_id）
-- 与外部/共享后端 W3 Subject.id 的显式映射。表为空时不使用映射；不替换 knowledge_system.subject_id。
-- 未签核前不冻结“客户端提交本地 key 还是 W3 UUID”，服务层两种都接受并按本表归一为本地 key。
CREATE TABLE IF NOT EXISTS subject_ref (
  subject_key        TEXT PRIMARY KEY,
  w3_subject_id      TEXT NOT NULL UNIQUE,
  display_name       TEXT,
  unit               TEXT,
  created_at         TEXT NOT NULL,
  CHECK (length(trim(subject_key)) > 0),
  CHECK (length(trim(w3_subject_id)) > 0)
);

-- 防止一个键同时作为本地 subject key 与另一行的 W3 id（避免解析歧义）。
CREATE TRIGGER IF NOT EXISTS trg_subject_ref_alias_collision_insert
BEFORE INSERT ON subject_ref
FOR EACH ROW
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM subject_ref r
     WHERE r.w3_subject_id = NEW.subject_key OR r.subject_key = NEW.w3_subject_id
  ) THEN RAISE(ABORT, 'SUBJECT_MAPPING_CONFLICT') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_subject_ref_alias_collision_update
BEFORE UPDATE OF subject_key, w3_subject_id ON subject_ref
FOR EACH ROW
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM subject_ref r
     WHERE r.subject_key <> OLD.subject_key
       AND (r.w3_subject_id = NEW.subject_key OR r.subject_key = NEW.w3_subject_id)
  ) THEN RAISE(ABORT, 'SUBJECT_MAPPING_CONFLICT') END;
END;

-- 稳定标识：标准知识体系。current_version_id 与 knowledge_version 形成逻辑环：
-- 用双向 DEFERRABLE 复合 FK 在事务提交时校验“当前指针 <-> 已发布版本”一致（R8）。
-- 发布事务内可先归档旧版本/发布新版本/更新指针，提交时统一检查；系统新建时指针可为 NULL。
CREATE TABLE IF NOT EXISTS knowledge_system (
  id                 TEXT PRIMARY KEY,
  key                TEXT NOT NULL UNIQUE,
  subject_id         TEXT NOT NULL,
  name               TEXT NOT NULL,
  is_active          INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  current_version_id TEXT,
  created_at         TEXT NOT NULL,
  FOREIGN KEY (current_version_id, id)
    REFERENCES knowledge_version(id, published_system_id)
    DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_knowledge_system_active_subject
  ON knowledge_system(subject_id) WHERE is_active = 1;
-- 延迟复合 FK 的父键索引：指针必须指向同 system 的 PUBLISHED 版本。
CREATE UNIQUE INDEX IF NOT EXISTS ux_knowledge_system_current_identity
  ON knowledge_system(current_version_id, id);

-- 版本元数据：版本号在 system 内单调递增；PUBLISHED/ARCHIVED 为不可变快照，DRAFT 可经 catalog-operations 修改。
-- published_system_id 仅在该版本为 PUBLISHED 时非空，配合两条延迟复合 FK 保证：
-- 每个 PUBLISHED 版本必然被本 system 的 current_version_id 指向，且指针只能指向本 system 的 PUBLISHED 版本。
CREATE TABLE IF NOT EXISTS knowledge_version (
  id                  TEXT PRIMARY KEY,
  system_id           TEXT NOT NULL REFERENCES knowledge_system(id) ON DELETE RESTRICT,
  version             INTEGER NOT NULL CHECK (version > 0),
  status              TEXT NOT NULL CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  parent_version_id   TEXT REFERENCES knowledge_version(id) ON DELETE SET NULL,
  mode                TEXT NOT NULL CHECK (mode IN ('replace', 'merge')),
  source_kind         TEXT NOT NULL,
  source_ref          TEXT NOT NULL,
  revision            INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  snapshot_hash       TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  published_at        TEXT,
  published_system_id TEXT GENERATED ALWAYS AS (
    CASE WHEN status = 'PUBLISHED' THEN system_id ELSE NULL END
  ) STORED,
  UNIQUE (system_id, version),
  FOREIGN KEY (id, published_system_id)
    REFERENCES knowledge_system(current_version_id, id)
    DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_knowledge_version_id_published_system
  ON knowledge_version(id, published_system_id);

-- 标准节点主数据：只存稳定身份与外部映射，不存随版本变化的标题/层级/顺序。
-- 不随版本删除；历史个人资产仍可引用旧节点 id。
CREATE TABLE IF NOT EXISTS standard_node (
  id           TEXT PRIMARY KEY,
  system_id    TEXT NOT NULL REFERENCES knowledge_system(id) ON DELETE RESTRICT,
  external_key TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (system_id, external_key)
);

-- 版本快照节点：同一 node_id 跨版本保留 id；parent_id 指向同一版本快照内的节点。
CREATE TABLE IF NOT EXISTS knowledge_version_node (
  version_id    TEXT NOT NULL REFERENCES knowledge_version(id) ON DELETE CASCADE,
  node_id       TEXT NOT NULL REFERENCES standard_node(id) ON DELETE RESTRICT,
  parent_id     TEXT,
  sibling_order INTEGER NOT NULL CHECK (sibling_order >= 0),
  title         TEXT NOT NULL CHECK (length(trim(title)) > 0),
  definition    TEXT NOT NULL,
  formula       TEXT NOT NULL,
  PRIMARY KEY (version_id, node_id),
  CHECK (parent_id IS NULL OR parent_id <> node_id),
  FOREIGN KEY (version_id, parent_id)
    REFERENCES knowledge_version_node(version_id, node_id) ON DELETE RESTRICT
);
-- SQLite 中多个 NULL 不冲突，因此用表达式索引把根节点统一视为同一个父级占位符。
CREATE UNIQUE INDEX IF NOT EXISTS ux_knowledge_version_node_sibling
  ON knowledge_version_node(version_id, COALESCE(parent_id, '~root'), sibling_order);
-- 同一 system 同时至多一个 PUBLISHED 版本；发布事务先归档旧版本再发布新版本，可满足本索引。
CREATE UNIQUE INDEX IF NOT EXISTS ux_knowledge_version_single_published
  ON knowledge_version(system_id) WHERE status = 'PUBLISHED';

-- 标准边：版本快照内 nodes 之间的关联；related 可成环，不定义父子关系。
-- 预留（首版不开放编辑）：本表只允许同一 version_id 快照内节点的关联（见下方复合 FK）。
-- 跨知识体系关联不在首版通过放宽本表 FK/新增 kind 开放；未来如需要，应新增独立候选表/关联类型，
-- 先完成 W4 决策清单中的产品/权限/统计口径签核（建议项见清单第 4 节，不新增 W4-D 编号）。
CREATE TABLE IF NOT EXISTS standard_edge (
  version_id TEXT NOT NULL REFERENCES knowledge_version(id) ON DELETE CASCADE,
  edge_id    TEXT NOT NULL,
  source_id  TEXT NOT NULL,
  target_id  TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'related' CHECK (kind IN ('related')),
  PRIMARY KEY (version_id, edge_id),
  UNIQUE (version_id, source_id, target_id, kind),
  FOREIGN KEY (version_id, source_id)
    REFERENCES knowledge_version_node(version_id, node_id) ON DELETE CASCADE,
  FOREIGN KEY (version_id, target_id)
    REFERENCES knowledge_version_node(version_id, node_id) ON DELETE CASCADE,
  CHECK (source_id <> target_id)
);

-- 幂等导入记录：第三轮候选（W4-D22）按 (system_id, actor_user_id, idempotency_key) 唯一，
-- 与 W2 ClientOperation(userId, operationId)、W3 AiReplayJob(owner, operation) 的“按账号作用域”对齐；
-- request_hash 不同则 409 IDEMPOTENCY_CONFLICT。actor_user_id 默认 'system' 仅为兼容既有直接 SQL 夹具。
CREATE TABLE IF NOT EXISTS knowledge_import (
  system_id       TEXT NOT NULL REFERENCES knowledge_system(id) ON DELETE RESTRICT,
  actor_user_id   TEXT NOT NULL DEFAULT 'system',
  idempotency_key TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  version_id      TEXT NOT NULL REFERENCES knowledge_version(id) ON DELETE RESTRICT,
  mode            TEXT NOT NULL CHECK (mode IN ('replace', 'merge')),
  source_kind     TEXT NOT NULL,
  source_ref      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (system_id, actor_user_id, idempotency_key)
);

-- 个人资产：id 在 (user_id, kind) 内唯一；资产可关联多个标准节点。
CREATE TABLE IF NOT EXISTS asset (
  user_id    TEXT NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  kind       TEXT NOT NULL CHECK (kind IN ('mistake', 'note')),
  id         TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  saved      INTEGER NOT NULL CHECK (saved IN (0, 1)),
  archived   INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  revision   INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, id)
);
CREATE INDEX IF NOT EXISTS ix_asset_subject_saved
  ON asset(user_id, subject_id, kind, saved);

-- 资产-节点关联：同一资产同一节点只保留一行（多节点计数去重的基础）。
CREATE TABLE IF NOT EXISTS asset_node (
  user_id   TEXT NOT NULL,
  kind      TEXT NOT NULL,
  asset_id  TEXT NOT NULL,
  node_id   TEXT NOT NULL REFERENCES standard_node(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, asset_id, node_id),
  FOREIGN KEY (user_id, kind, asset_id)
    REFERENCES asset(user_id, kind, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_asset_node_node
  ON asset_node(node_id, user_id, kind);

-- 个人理解文档：每个用户每个节点至多一份，id 为稳定个人文档资产 id。
CREATE TABLE IF NOT EXISTS personal_understanding (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  node_id    TEXT NOT NULL REFERENCES standard_node(id) ON DELETE RESTRICT,
  body       TEXT NOT NULL,
  saved      INTEGER NOT NULL CHECK (saved IN (0, 1)),
  revision   INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  UNIQUE (user_id, node_id)
);
CREATE INDEX IF NOT EXISTS ix_personal_understanding_node
  ON personal_understanding(node_id, user_id, saved);

-- ============ 数据库级兜底约束（W4-B.T01 加深，原型验证用） ============
-- 服务层已有循环/科目/引用校验，以下触发器防止绕过服务的直接 SQL 写入破坏完整性。
-- 说明：下列约束仅进入本原型 DDL，未执行正式 PostgreSQL 迁移，也未合入正式数据库。

-- 1) 父子关系成环：插入时父节点不得是自身后代；更新 parent_id 时新父不得是自身或自身后代。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_node_cycle_insert
BEFORE INSERT ON knowledge_version_node
FOR EACH ROW
WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    WITH RECURSIVE ancestors(version_id, node_id, parent_id) AS (
      SELECT version_id, node_id, parent_id
        FROM knowledge_version_node
       WHERE version_id = NEW.version_id AND node_id = NEW.parent_id
      UNION
      SELECT n.version_id, n.node_id, n.parent_id
        FROM knowledge_version_node n
        JOIN ancestors a ON n.version_id = a.version_id AND n.node_id = a.parent_id
    )
    SELECT 1 FROM ancestors WHERE version_id = NEW.version_id AND node_id = NEW.node_id
  ) THEN RAISE(ABORT, 'CATALOG_CYCLE') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_node_cycle_update
BEFORE UPDATE OF parent_id, version_id, node_id ON knowledge_version_node
FOR EACH ROW
WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NEW.parent_id = NEW.node_id OR EXISTS (
    WITH RECURSIVE ancestors(version_id, node_id, parent_id) AS (
      SELECT version_id, node_id, parent_id
        FROM knowledge_version_node
       WHERE version_id = NEW.version_id AND node_id = NEW.parent_id
      UNION
      SELECT n.version_id, n.node_id, n.parent_id
        FROM knowledge_version_node n
        JOIN ancestors a ON n.version_id = a.version_id AND n.node_id = a.parent_id
    )
    SELECT 1 FROM ancestors WHERE version_id = NEW.version_id AND node_id = NEW.node_id
  ) THEN RAISE(ABORT, 'CATALOG_CYCLE') END;
END;

-- 2) 个人资产-节点关联必须同科目：asset.subject_id = 节点所属 knowledge_system.subject_id。
CREATE TRIGGER IF NOT EXISTS trg_asset_node_subject_insert
BEFORE INSERT ON asset_node
FOR EACH ROW
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM asset a
      JOIN standard_node n ON n.id = NEW.node_id
      JOIN knowledge_system s ON s.id = n.system_id
     WHERE a.user_id = NEW.user_id AND a.kind = NEW.kind AND a.id = NEW.asset_id
       AND a.subject_id <> s.subject_id
  ) THEN RAISE(ABORT, 'ASSET_NODE_SUBJECT_MISMATCH') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_asset_node_subject_update
BEFORE UPDATE OF user_id, kind, asset_id, node_id ON asset_node
FOR EACH ROW
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM asset a
      JOIN standard_node n ON n.id = NEW.node_id
      JOIN knowledge_system s ON s.id = n.system_id
     WHERE a.user_id = NEW.user_id AND a.kind = NEW.kind AND a.id = NEW.asset_id
       AND a.subject_id <> s.subject_id
  ) THEN RAISE(ABORT, 'ASSET_NODE_SUBJECT_MISMATCH') END;
END;

-- 资产 subject_id 变更时，既有节点关联必须仍同科目。
CREATE TRIGGER IF NOT EXISTS trg_asset_subject_update
BEFORE UPDATE OF subject_id ON asset
FOR EACH ROW
WHEN OLD.subject_id <> NEW.subject_id
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM asset_node an
      JOIN standard_node n ON n.id = an.node_id
      JOIN knowledge_system s ON s.id = n.system_id
     WHERE an.user_id = OLD.user_id AND an.kind = OLD.kind AND an.asset_id = OLD.id
       AND s.subject_id <> NEW.subject_id
  ) THEN RAISE(ABORT, 'ASSET_NODE_SUBJECT_MISMATCH') END;
END;

-- 2.1) 已归档资产不得新建节点关联（历史关联保留；恢复后可继续关联）。
CREATE TRIGGER IF NOT EXISTS trg_asset_node_not_archived_insert
BEFORE INSERT ON asset_node
FOR EACH ROW
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM asset a
     WHERE a.user_id = NEW.user_id AND a.kind = NEW.kind AND a.id = NEW.asset_id
       AND a.archived = 1
  ) THEN RAISE(ABORT, 'ASSET_ARCHIVED') END;
END;

-- 3) 幂等导入记录必须指向同一 system 的版本。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_import_version_system
BEFORE INSERT ON knowledge_import
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM knowledge_version v WHERE v.id = NEW.version_id AND v.system_id = NEW.system_id
)
BEGIN
  SELECT RAISE(ABORT, 'IMPORT_VERSION_MISMATCH');
END;

-- 4) knowledge_system.current_version_id 必须指向本系统已发布版本（写入时校验；归档旧版本由服务层发布事务保证）。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_system_current_insert
BEFORE INSERT ON knowledge_system
FOR EACH ROW
WHEN NEW.current_version_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM knowledge_version v
     WHERE v.id = NEW.current_version_id AND v.system_id = NEW.id AND v.status = 'PUBLISHED'
  ) THEN RAISE(ABORT, 'CURRENT_VERSION_INVALID') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_system_current_update
BEFORE UPDATE OF current_version_id ON knowledge_system
FOR EACH ROW
WHEN NEW.current_version_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM knowledge_version v
     WHERE v.id = NEW.current_version_id AND v.system_id = NEW.id AND v.status = 'PUBLISHED'
  ) THEN RAISE(ABORT, 'CURRENT_VERSION_INVALID') END;
END;

-- 5) 标准节点所属 system 的 subject_id 不可在存在标准节点或任何版本后修改（避免历史资产/版本科目失配）。
--    第三轮候选：只要已产生版本即拒绝；是否允许“空体系改科目”或整体迁移由产品/后端决策（W4-D27）。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_system_subject_immutable
BEFORE UPDATE OF subject_id ON knowledge_system
FOR EACH ROW
WHEN OLD.subject_id <> NEW.subject_id
  AND (EXISTS (SELECT 1 FROM standard_node n WHERE n.system_id = NEW.id)
       OR EXISTS (SELECT 1 FROM knowledge_version v WHERE v.system_id = NEW.id))
BEGIN
  SELECT RAISE(ABORT, 'KNOWLEDGE_SYSTEM_SUBJECT_IMMUTABLE');
END;

-- ============ R5–R8 联合审查修复轮：版本/节点/发布/指针一致性硬约束 ============
-- 说明：仅本原型 DDL；正式 PostgreSQL 等价映射（复合 FK、生成列/唯一索引、触发器）待 D11/D18 签核。

-- R5) 版本快照中的节点必须属于版本所在体系（同一 system）。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_node_system_insert
BEFORE INSERT ON knowledge_version_node
FOR EACH ROW
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM knowledge_version v
      JOIN standard_node n ON n.id = NEW.node_id
     WHERE v.id = NEW.version_id AND n.system_id <> v.system_id
  ) THEN RAISE(ABORT, 'NODE_VERSION_SYSTEM_MISMATCH') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_node_system_update
BEFORE UPDATE OF version_id, node_id ON knowledge_version_node
FOR EACH ROW
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM knowledge_version v
      JOIN standard_node n ON n.id = NEW.node_id
     WHERE v.id = NEW.version_id AND n.system_id <> v.system_id
  ) THEN RAISE(ABORT, 'NODE_VERSION_SYSTEM_MISMATCH') END;
END;

-- R5) 标准节点与版本元数据的体系归属不可迁移（避免快照/历史资产引用被静默改宗）。
CREATE TRIGGER IF NOT EXISTS trg_standard_node_system_immutable
BEFORE UPDATE OF system_id ON standard_node
FOR EACH ROW
WHEN OLD.system_id <> NEW.system_id
BEGIN
  SELECT RAISE(ABORT, 'NODE_SYSTEM_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_system_immutable
BEFORE UPDATE OF system_id ON knowledge_version
FOR EACH ROW
WHEN OLD.system_id <> NEW.system_id
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

-- R6) 父版本必须与子版本同 system，且不得自引用。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_parent_insert
BEFORE INSERT ON knowledge_version
FOR EACH ROW
WHEN NEW.parent_version_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NEW.parent_version_id = NEW.id THEN RAISE(ABORT, 'PARENT_VERSION_SELF')
    WHEN EXISTS (
      SELECT 1 FROM knowledge_version p
       WHERE p.id = NEW.parent_version_id AND p.system_id <> NEW.system_id
    ) THEN RAISE(ABORT, 'PARENT_VERSION_SYSTEM_MISMATCH')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_parent_update
BEFORE UPDATE OF parent_version_id, system_id ON knowledge_version
FOR EACH ROW
WHEN NEW.parent_version_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NEW.parent_version_id = NEW.id THEN RAISE(ABORT, 'PARENT_VERSION_SELF')
    WHEN EXISTS (
      SELECT 1 FROM knowledge_version p
       WHERE p.id = NEW.parent_version_id AND p.system_id <> NEW.system_id
    ) THEN RAISE(ABORT, 'PARENT_VERSION_SYSTEM_MISMATCH')
  END;
END;

-- R6b) 版本父链必须无环（独立复审 N6；独立复审报告未找到，依据缺失，独立复现）。
-- 为什么用 AFTER 触发器：deferred FK 事务内可以先插入指向尚未插入父版本的子行，再插入父行；
-- BEFORE INSERT 时看不到尚未存在的行，无法发现这种“先子后父”闭合的环。AFTER 插入后新行已存在，
-- 沿 parent_version_id 向上走即可检测；第二个闭合环的写入被拒绝，整条语句回滚。
-- 使用 UNION（去重）保证遇到历史脏环时递归仍能终止；BEFORE 的 R6 自引用/跨体系错误优先于本触发器。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_parent_cycle_insert
AFTER INSERT ON knowledge_version
FOR EACH ROW
WHEN NEW.parent_version_id IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    WITH RECURSIVE ancestors(id) AS (
      SELECT parent_version_id
        FROM knowledge_version
       WHERE id = NEW.id AND parent_version_id IS NOT NULL
      UNION
      SELECT v.parent_version_id
        FROM ancestors a
        JOIN knowledge_version v ON v.id = a.id
       WHERE v.parent_version_id IS NOT NULL
    )
    SELECT 1 FROM ancestors WHERE id = NEW.id
  ) THEN RAISE(ABORT, 'PARENT_VERSION_CYCLE') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_parent_cycle_update
AFTER UPDATE OF parent_version_id, id, system_id ON knowledge_version
FOR EACH ROW
WHEN NEW.parent_version_id IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    WITH RECURSIVE ancestors(id) AS (
      SELECT parent_version_id
        FROM knowledge_version
       WHERE id = NEW.id AND parent_version_id IS NOT NULL
      UNION
      SELECT v.parent_version_id
        FROM ancestors a
        JOIN knowledge_version v ON v.id = a.id
       WHERE v.parent_version_id IS NOT NULL
    )
    SELECT 1 FROM ancestors WHERE id = NEW.id
  ) THEN RAISE(ABORT, 'PARENT_VERSION_CYCLE') END;
END;

-- R7) PUBLISHED/ARCHIVED 版本元数据不可变；只允许生命周期状态的单向迁移：
-- PUBLISHED -> ARCHIVED（发布新版本时归档旧版本）；ARCHIVED 保持 ARCHIVED；不允许改回/DRAFT/删除。
-- DRAFT -> PUBLISHED 由服务层发布事务完成，不受本触发器限制。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_published_immutable
BEFORE UPDATE ON knowledge_version
FOR EACH ROW
WHEN OLD.status IN ('PUBLISHED', 'ARCHIVED')
  AND (
    OLD.id <> NEW.id
    OR OLD.system_id <> NEW.system_id
    OR OLD.version <> NEW.version
    OR OLD.parent_version_id IS NOT NEW.parent_version_id
    OR OLD.mode <> NEW.mode
    OR OLD.source_kind <> NEW.source_kind
    OR OLD.source_ref <> NEW.source_ref
    OR OLD.revision <> NEW.revision
    OR OLD.snapshot_hash <> NEW.snapshot_hash
    OR OLD.created_at <> NEW.created_at
    OR OLD.published_at IS NOT NEW.published_at
    OR (OLD.status = 'PUBLISHED' AND NEW.status NOT IN ('PUBLISHED', 'ARCHIVED'))
    OR (OLD.status = 'ARCHIVED' AND NEW.status <> 'ARCHIVED')
  )
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_published_delete
BEFORE DELETE ON knowledge_version
FOR EACH ROW
WHEN OLD.status IN ('PUBLISHED', 'ARCHIVED')
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

-- R7) 非 DRAFT 版本的快照节点/边不可新增、修改、删除；DRAFT 的正常编辑与发布前重写放行。
-- 使用 AFTER 触发器，保留原有 FK/CHECK/BEFORE 环路触发器的错误优先级。
CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_node_immutable_insert
AFTER INSERT ON knowledge_version_node
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM knowledge_version v
   WHERE v.id = NEW.version_id AND v.status <> 'DRAFT'
)
AND EXISTS (SELECT 1 FROM standard_node n WHERE n.id = NEW.node_id)
AND (NEW.parent_id IS NULL OR EXISTS (
  SELECT 1 FROM knowledge_version_node p
   WHERE p.version_id = NEW.version_id AND p.node_id = NEW.parent_id
))
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_node_immutable_update
AFTER UPDATE ON knowledge_version_node
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM knowledge_version v
   WHERE v.id IN (OLD.version_id, NEW.version_id) AND v.status <> 'DRAFT'
)
AND EXISTS (SELECT 1 FROM standard_node n WHERE n.id = NEW.node_id)
AND (NEW.parent_id IS NULL OR EXISTS (
  SELECT 1 FROM knowledge_version_node p
   WHERE p.version_id = NEW.version_id AND p.node_id = NEW.parent_id
))
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_version_node_immutable_delete
AFTER DELETE ON knowledge_version_node
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM knowledge_version v
   WHERE v.id = OLD.version_id AND v.status <> 'DRAFT'
)
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_standard_edge_immutable_insert
AFTER INSERT ON standard_edge
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM knowledge_version v
   WHERE v.id = NEW.version_id AND v.status <> 'DRAFT'
)
AND EXISTS (
  SELECT 1 FROM knowledge_version_node n
   WHERE n.version_id = NEW.version_id AND n.node_id = NEW.source_id
)
AND EXISTS (
  SELECT 1 FROM knowledge_version_node n
   WHERE n.version_id = NEW.version_id AND n.node_id = NEW.target_id
)
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_standard_edge_immutable_update
AFTER UPDATE ON standard_edge
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM knowledge_version v
   WHERE v.id IN (OLD.version_id, NEW.version_id) AND v.status <> 'DRAFT'
)
AND EXISTS (
  SELECT 1 FROM knowledge_version_node n
   WHERE n.version_id = NEW.version_id AND n.node_id = NEW.source_id
)
AND EXISTS (
  SELECT 1 FROM knowledge_version_node n
   WHERE n.version_id = NEW.version_id AND n.node_id = NEW.target_id
)
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_standard_edge_immutable_delete
AFTER DELETE ON standard_edge
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM knowledge_version v
   WHERE v.id = OLD.version_id AND v.status <> 'DRAFT'
)
BEGIN
  SELECT RAISE(ABORT, 'VERSION_IMMUTABLE');
END;

-- R8) 当前发布指针的一致性由 knowledge_system/knowledge_version 上的双向延迟复合 FK
-- （见建表处）+ ux_knowledge_version_single_published + 上方 current_version_id 触发器共同保证：
--   * PUBLISHED 版本必然被其 system 的 current_version_id 指向；
--   * current_version_id 只能指向本 system 的 PUBLISHED 版本；
--   * 每个 system 至多一个 PUBLISHED 版本；
--   * 发布事务内允许先归档/发布/改指针，COMMIT 时统一校验，失败整体回滚。
-- current_version_id 的写入仍由 trg_knowledge_system_current_insert/update 提前给出 CURRENT_VERSION_INVALID。

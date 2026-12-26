/**
 * FlowForge 预置架构模板、边语义类型与带操作主体约束的业务路径不变量 (v3.0)
 */

export const NODE_TYPES = {
  client: { label: "Client", layer: 0, accent: "#38bdf8", badge: "EDGE" },
  gateway: { label: "API Gateway", layer: 1, accent: "#22d3ee", badge: "GW" },
  auth: { label: "Auth / IAM", layer: 1, accent: "#34d399", badge: "AUTH" },
  service: { label: "Service", layer: 2, accent: "#f59e0b", badge: "SVC" },
  ai: { label: "AI / LLM", layer: 2, accent: "#fb7185", badge: "AI" },
  cache: { label: "Cache", layer: 3, accent: "#2dd4bf", badge: "CACHE" },
  queue: { label: "Message Queue", layer: 3, accent: "#fbbf24", badge: "MQ" },
  database: { label: "Database", layer: 4, accent: "#60a5fa", badge: "DB" },
};

export const EDGE_KINDS = {
  sync: { label: "Sync RPC/HTTP", isSync: true },
  async_pub: { label: "Async Publish", isSync: false },
  async_sub: { label: "Async Consume", isSync: false },
  db_read: { label: "DB Read", isSync: true },
  db_write: { label: "DB Write", isSync: true },
  auth_check: { label: "Auth Verify", isSync: true },
};

export const PRESETS = {
  "fragile-shop": {
    id: "fragile-shop",
    name: "Fragile E-Commerce (Audit & Veto Demo)",
    description:
      "Intentionally fragile storefront with direct DB exposure, missing perimeter gateway/auth, synchronous Order<->Inventory cycle, uncached catalog read hotspot, and an orphan job.",
    businessPaths: [
      {
        id: "bp_place_order",
        name: "Place Order -> Order Write",
        from: "web_app",
        via: "order_svc",
        to: "primary_db",
        allowAsync: false,
        requiredOperation: { actor: "order_svc", target: "primary_db", op: "order_write", kind: "db_write" },
      },
      {
        id: "bp_inventory_callback",
        name: "Inventory Result -> Order",
        from: "inventory_svc",
        to: "order_svc",
        allowAsync: true,
        requiredEventOp: "inventory_result",
      },
      {
        id: "bp_catalog_read",
        name: "Catalog Read Path",
        from: "web_app",
        via: "catalog_svc",
        to: "primary_db",
        allowAsync: false,
        requiredOperation: { actor: "catalog_svc", target: "primary_db", op: "catalog_read", allowCacheHop: true },
      },
    ],
    nodes: [
      { id: "web_app", label: "Web Storefront", type: "client", replicas: 1, x: 60, y: 195 },
      { id: "order_svc", label: "Order Service", type: "service", replicas: 1, x: 345, y: 88 },
      { id: "inventory_svc", label: "Inventory Service", type: "service", replicas: 1, x: 345, y: 268 },
      { id: "catalog_svc", label: "Catalog Service", type: "service", replicas: 1, x: 345, y: 428 },
      { id: "primary_db", label: "Primary Postgres", type: "database", replicas: 1, x: 700, y: 235 },
      { id: "legacy_cron", label: "Legacy Report Job", type: "service", replicas: 1, x: 700, y: 428 },
    ],
    edges: [
      { id: "e1", from: "web_app", to: "order_svc", label: "POST /orders", kind: "sync", op: "order_submit" },
      { id: "e2", from: "web_app", to: "catalog_svc", label: "GET /items", kind: "sync", op: "catalog_browse" },
      { id: "e3", from: "web_app", to: "primary_db", label: "Direct SQL (Unsafe)", kind: "db_read", op: "unsafe_sql" },
      { id: "e4", from: "order_svc", to: "inventory_svc", label: "Reserve Stock", kind: "sync", op: "stock_reserve" },
      { id: "e5", from: "inventory_svc", to: "order_svc", label: "Sync Callback", kind: "sync", op: "inventory_result" },
      { id: "e6", from: "order_svc", to: "primary_db", label: "Write Order", kind: "db_write", op: "order_write" },
      { id: "e7", from: "inventory_svc", to: "primary_db", label: "Update Stock", kind: "db_write", op: "inventory_write" },
      { id: "e8", from: "catalog_svc", to: "primary_db", label: "Read Catalog", kind: "db_read", op: "catalog_read" },
    ],
  },

  "ai-rag-platform": {
    id: "ai-rag-platform",
    name: "Production AI RAG Platform",
    description:
      "Resilient Retrieval-Augmented Generation platform with Gateway, Auth, Redis semantic cache, async ingestion queue, and replicated vector + metadata stores.",
    businessPaths: [
      {
        id: "bp_rag_query",
        name: "User Query -> Vector DB",
        from: "client_ui",
        via: "rag_orch",
        to: "vector_db",
        allowAsync: false,
        requiredOperation: { actor: "rag_orch", target: "vector_db", op: "vector_retrieve", allowCacheHop: true },
      },
      {
        id: "bp_rag_ingest",
        name: "Doc Upload -> Vector DB",
        from: "client_ui",
        via: "ingest_mq",
        to: "vector_db",
        allowAsync: true,
        requiredEventOp: "doc_embed",
      },
    ],
    nodes: [
      { id: "client_ui", label: "Web & SDK Clients", type: "client", replicas: 2, x: 55, y: 210 },
      { id: "api_gw", label: "Edge API Gateway", type: "gateway", replicas: 3, x: 245, y: 210 },
      { id: "auth_svc", label: "OAuth2 / Policy", type: "auth", replicas: 2, x: 245, y: 65 },
      { id: "rag_orch", label: "RAG Orchestrator", type: "ai", replicas: 3, x: 465, y: 210 },
      { id: "sem_cache", label: "Redis Semantic Cache", type: "cache", replicas: 2, x: 645, y: 80 },
      { id: "ingest_mq", label: "Doc Ingestion Queue", type: "queue", replicas: 2, x: 465, y: 370 },
      { id: "vector_db", label: "Vector Index Cluster", type: "database", replicas: 3, x: 825, y: 155 },
      { id: "meta_db", label: "Metadata Postgres", type: "database", replicas: 2, x: 825, y: 315 },
    ],
    edges: [
      { id: "r1", from: "client_ui", to: "api_gw", label: "TLS / Stream", kind: "sync", op: "rag_ingress" },
      { id: "r2", from: "api_gw", to: "auth_svc", label: "Verify JWT", kind: "auth_check", op: "jwt_verify" },
      { id: "r3", from: "api_gw", to: "rag_orch", label: "Query Prompt", kind: "sync", op: "rag_query" },
      { id: "r4", from: "rag_orch", to: "sem_cache", label: "Cache Lookup", kind: "db_read", op: "vector_retrieve" },
      { id: "r5", from: "sem_cache", to: "vector_db", label: "Miss -> Top-K", kind: "db_read", op: "vector_retrieve" },
      { id: "r6", from: "rag_orch", to: "meta_db", label: "Fetch ACLs", kind: "db_read", op: "acl_read" },
      { id: "r7", from: "api_gw", to: "ingest_mq", label: "Upload Docs", kind: "async_pub", op: "doc_embed" },
      { id: "r8", from: "ingest_mq", to: "vector_db", label: "Async Embed", kind: "async_sub", op: "doc_embed" },
    ],
  },

  "realtime-payments": {
    id: "realtime-payments",
    name: "Event-Driven Payment Gateway",
    description:
      "High-availability payment processor separating synchronous authorization from asynchronous ledger settlement via Kafka.",
    businessPaths: [
      {
        id: "bp_pay_auth",
        name: "Checkout -> Fraud & Auth",
        from: "merchant_sdk",
        via: "auth_core",
        to: "fraud_ai",
        allowAsync: false,
      },
      {
        id: "bp_pay_settle",
        name: "Auth -> Async Ledger",
        from: "auth_core",
        via: "tx_kafka",
        to: "ledger_db",
        allowAsync: true,
        requiredEventOp: "ledger_settle",
      },
    ],
    nodes: [
      { id: "merchant_sdk", label: "Merchant Checkout", type: "client", replicas: 2, x: 55, y: 210 },
      { id: "pay_gw", label: "Payment API Gateway", type: "gateway", replicas: 3, x: 245, y: 210 },
      { id: "iam_vault", label: "mTLS / Token Auth", type: "auth", replicas: 2, x: 245, y: 65 },
      { id: "fraud_ai", label: "Fraud Risk Scorer", type: "ai", replicas: 2, x: 465, y: 85 },
      { id: "auth_core", label: "Card Auth Service", type: "service", replicas: 3, x: 465, y: 235 },
      { id: "idemp_cache", label: "Idempotency Redis", type: "cache", replicas: 2, x: 465, y: 390 },
      { id: "tx_kafka", label: "Settlement Kafka", type: "queue", replicas: 3, x: 665, y: 235 },
      { id: "ledger_db", label: "Double-Entry Ledger", type: "database", replicas: 3, x: 835, y: 315 },
    ],
    edges: [
      { id: "p1", from: "merchant_sdk", to: "pay_gw", label: "mTLS Charge", kind: "sync", op: "charge_req" },
      { id: "p2", from: "pay_gw", to: "iam_vault", label: "Validate Key", kind: "auth_check", op: "mtls_verify" },
      { id: "p3", from: "pay_gw", to: "auth_core", label: "Authorize", kind: "sync", op: "card_auth" },
      { id: "p4", from: "auth_core", to: "fraud_ai", label: "Score <50ms", kind: "sync", op: "fraud_score" },
      { id: "p5", from: "auth_core", to: "idemp_cache", label: "Dedup Key", kind: "db_read", op: "idemp_check" },
      { id: "p6", from: "auth_core", to: "tx_kafka", label: "Emit Event", kind: "async_pub", op: "ledger_settle" },
      { id: "p7", from: "tx_kafka", to: "ledger_db", label: "Commit Entry", kind: "async_sub", op: "ledger_settle" },
    ],
  },

  "minimal-saas": {
    id: "minimal-saas",
    name: "Minimal SaaS Starter",
    description: "Clean 3-tier starter canvas ready for conversational expansion and perimeter hardening.",
    businessPaths: [
      {
        id: "bp_saas_core",
        name: "SPA -> API -> DB",
        from: "browser_client",
        via: "api_server",
        to: "app_db",
        allowAsync: false,
      },
    ],
    nodes: [
      { id: "browser_client", label: "Browser SPA", type: "client", replicas: 1, x: 85, y: 215 },
      { id: "api_server", label: "Core API Server", type: "service", replicas: 2, x: 395, y: 215 },
      { id: "app_db", label: "Application DB", type: "database", replicas: 2, x: 715, y: 215 },
    ],
    edges: [
      { id: "m1", from: "browser_client", to: "api_server", label: "REST / JSON", kind: "sync", op: "api_call" },
      { id: "m2", from: "api_server", to: "app_db", label: "SQL Queries", kind: "db_read", op: "db_query" },
    ],
  },
};

export function clonePreset(presetId) {
  const src = PRESETS[presetId] || PRESETS["fragile-shop"];
  return {
    presetId: src.id,
    title: src.name,
    businessPaths: (src.businessPaths || []).map((bp) => ({
      ...bp,
      requiredOperation: bp.requiredOperation ? { ...bp.requiredOperation } : undefined,
    })),
    nodes: src.nodes.map((n) => ({ ...n })),
    edges: src.edges.map((e) => ({ kind: "sync", ...e })),
  };
}

-- =========================================================
-- MYSQL / MARIADB SCHEMA FOR MI ADVANTAGE (Hostinger)
-- Apply with:  npm run db:init   (reads MYSQL_* from .env)
-- Idempotent: safe to re-run. No demo data; the API server seeds the
-- default admin on first start when `admins` is empty.
-- =========================================================

CREATE TABLE IF NOT EXISTS admins (
    id VARCHAR(100) PRIMARY KEY,
    name TEXT NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    password TEXT NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'admin',
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    email_verified BOOLEAN NOT NULL DEFAULT false,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS shops (
    id VARCHAR(100) PRIMARY KEY,
    shop_name TEXT NOT NULL,
    discount_percent INT NOT NULL DEFAULT 10,
    email VARCHAR(255) NOT NULL UNIQUE,
    password TEXT,
    profile_picture LONGTEXT,
    qr_code VARCHAR(50) UNIQUE,
    description TEXT,
    business_type VARCHAR(30) NOT NULL DEFAULT 'retail',
    discount_scope VARCHAR(30) NOT NULL DEFAULT 'all',
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    contract LONGTEXT,
    rdb_certificate LONGTEXT,
    email_verified BOOLEAN NOT NULL DEFAULT false,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customers (
    id VARCHAR(100) PRIMARY KEY,
    name TEXT NOT NULL,
    email VARCHAR(255) NULL UNIQUE,
    phone VARCHAR(50) NOT NULL,
    qr_code VARCHAR(50) NOT NULL UNIQUE,
    activation_pin VARCHAR(50) NULL,
    valid_until DATE NULL,
    customer_type VARCHAR(20) NOT NULL DEFAULT 'other',
    student_id TEXT,
    university TEXT,
    referee_number TEXT,
    card_status VARCHAR(20) NOT NULL DEFAULT 'active',
    credit_status VARCHAR(20) NOT NULL DEFAULT 'pending',
    subscription_status VARCHAR(20) NOT NULL DEFAULT 'unpaid',
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_customers_phone (phone)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS products (
    id VARCHAR(100) PRIMARY KEY,
    shop_id VARCHAR(100),
    name TEXT NOT NULL,
    price DECIMAL(12,2) NOT NULL DEFAULT 0,
    stock INT NOT NULL DEFAULT 0,
    description TEXT,
    image_url LONGTEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_products_shop_id (shop_id),
    FOREIGN KEY (shop_id) REFERENCES shops(id) ON UPDATE CASCADE ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sales (
    id VARCHAR(100) PRIMARY KEY,
    shop_id VARCHAR(100) NULL,
    customer_id VARCHAR(100) NULL,
    shop_name TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    amount_before_discount DECIMAL(12,2) NOT NULL,
    discount_percent INT NOT NULL,
    discount_applied DECIMAL(12,2) NOT NULL,
    final_amount DECIMAL(12,2) NOT NULL,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_sales_shop_id (shop_id),
    INDEX idx_sales_customer_id (customer_id),
    INDEX idx_sales_created_at (created_at),
    FOREIGN KEY (shop_id) REFERENCES shops(id) ON UPDATE CASCADE ON DELETE SET NULL,
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
    id VARCHAR(100) PRIMARY KEY,
    action TEXT NOT NULL,
    user_role VARCHAR(30) NOT NULL,
    user_email VARCHAR(255) NOT NULL,
    details TEXT NOT NULL,
    admin_id VARCHAR(100) NULL,
    shop_id VARCHAR(100) NULL,
    customer_id VARCHAR(100) NULL,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_audit_logs_admin_id (admin_id),
    INDEX idx_audit_logs_shop_id (shop_id),
    INDEX idx_audit_logs_customer_id (customer_id),
    INDEX idx_audit_logs_created_at (created_at),
    FOREIGN KEY (admin_id) REFERENCES admins(id) ON UPDATE CASCADE ON DELETE SET NULL,
    FOREIGN KEY (shop_id) REFERENCES shops(id) ON UPDATE CASCADE ON DELETE SET NULL,
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customization (
    id VARCHAR(100) PRIMARY KEY,
    theme_color VARCHAR(50) NOT NULL DEFAULT 'green',
    logo_url LONGTEXT,
    card_brand TEXT,
    card_logo_url LONGTEXT,
    card_wordmark TEXT,
    favicon_url LONGTEXT,
    title TEXT NOT NULL,
    subtitle TEXT,
    primary_color VARCHAR(50) DEFAULT '#059669',
    secondary_color VARCHAR(50) DEFAULT '#0d9488',
    accent_color VARCHAR(50) DEFAULT '#f59e0b',
    background_color VARCHAR(50) DEFAULT '#f8fafc',
    sidebar_color VARCHAR(50) DEFAULT '#ffffff',
    card_color VARCHAR(50) DEFAULT '#ffffff',
    text_primary_color VARCHAR(50) DEFAULT '#1e293b',
    text_secondary_color VARCHAR(50) DEFAULT '#64748b',
    font_family VARCHAR(100) DEFAULT 'Inter',
    heading_font VARCHAR(100) DEFAULT 'Space Grotesk',
    base_font_size VARCHAR(20) DEFAULT '14px',
    home_h1 TEXT,
    home_h2 TEXT,
    home_p TEXT,
    login_heading TEXT,
    login_subtext TEXT,
    signup_heading TEXT,
    signup_subtext TEXT,
    scan_title TEXT,
    scan_subtitle TEXT,
    login_background_type VARCHAR(30) DEFAULT 'gradient',
    login_background_value LONGTEXT,
    home_background_type VARCHAR(30) DEFAULT 'none',
    home_background_value LONGTEXT,
    feature1_title TEXT,
    feature1_desc TEXT,
    feature2_title TEXT,
    feature2_desc TEXT,
    feature3_title TEXT,
    feature3_desc TEXT,
    footer_text TEXT,
    footer_subtext TEXT,
    email_header_html LONGTEXT,
    email_footer_html LONGTEXT,
    custom_css LONGTEXT,
    credit_value_rwf INT NOT NULL DEFAULT 500,
    credits_per_referral INT NOT NULL DEFAULT 1,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS verification_codes (
    id VARCHAR(100) PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    code VARCHAR(20) NOT NULL,
    purpose VARCHAR(30) NOT NULL DEFAULT 'signup',
    user_type VARCHAR(20) NOT NULL DEFAULT 'shop',
    expires_at DATETIME(3) NOT NULL,
    used BOOLEAN NOT NULL DEFAULT false,
    payload_json MEDIUMTEXT NULL,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_verification_codes_email (email)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Server-only SMTP credentials for OTP signup and notifications (never exposed via generic CRUD).
CREATE TABLE IF NOT EXISTS email_settings (
    id VARCHAR(50) PRIMARY KEY,
    host VARCHAR(255) NOT NULL DEFAULT 'smtp.gmail.com',
    port INT NOT NULL DEFAULT 587,
    username VARCHAR(255) NOT NULL DEFAULT '',
    password_enc TEXT NULL,
    pass_hint VARCHAR(32) NOT NULL DEFAULT '',
    from_email VARCHAR(255) NOT NULL DEFAULT '',
    from_name VARCHAR(120) NOT NULL DEFAULT 'Mi Advantage',
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    updated_by VARCHAR(255) NOT NULL DEFAULT '',
    updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Referral credits: ledger of earned credits (1 per referred member, only after
-- their first subscription is paid) and cash payouts that consume them.
CREATE TABLE IF NOT EXISTS referral_payouts (
    id VARCHAR(100) PRIMARY KEY,
    referrer_id VARCHAR(100) NOT NULL,
    credits INT NOT NULL,
    amount_rwf INT NOT NULL,
    method VARCHAR(30) NOT NULL DEFAULT 'cash',
    reference VARCHAR(255) DEFAULT '',
    note VARCHAR(500) DEFAULT '',
    paid_by VARCHAR(255) DEFAULT '',
    status VARCHAR(20) NOT NULL DEFAULT 'completed',
    pawapay_id VARCHAR(64) NULL,
    provider VARCHAR(40) NOT NULL DEFAULT '',
    phone VARCHAR(30) NOT NULL DEFAULT '',
    provider_txn_id VARCHAR(100) NOT NULL DEFAULT '',
    provider_status VARCHAR(30) NOT NULL DEFAULT '',
    failure_reason VARCHAR(500) NOT NULL DEFAULT '',
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_payouts_pawapay (pawapay_id),
    INDEX idx_payouts_referrer (referrer_id),
    FOREIGN KEY (referrer_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS referral_rewards (
    id VARCHAR(100) PRIMARY KEY,
    referrer_id VARCHAR(100) NOT NULL,
    referee_id VARCHAR(100) NULL,
    referee_name VARCHAR(255) NOT NULL DEFAULT '',
    referee_qr_code VARCHAR(50) NOT NULL DEFAULT '',
    credits INT NOT NULL DEFAULT 1,
    credit_value_rwf INT NOT NULL DEFAULT 500,
    status VARCHAR(10) NOT NULL DEFAULT 'earned',
    payout_id VARCHAR(100) NULL,
    earned_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    paid_at DATETIME(3) NULL,
    UNIQUE KEY uq_reward_referee (referee_id),
    INDEX idx_rewards_referrer_status (referrer_id, status),
    FOREIGN KEY (referrer_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE CASCADE,
    FOREIGN KEY (referee_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE SET NULL,
    FOREIGN KEY (payout_id) REFERENCES referral_payouts(id) ON UPDATE CASCADE ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Server-only payment gateway credentials (never exposed via generic /api/db/:table CRUD).
CREATE TABLE IF NOT EXISTS payment_settings (
    id VARCHAR(50) PRIMARY KEY,
    provider VARCHAR(50) NOT NULL DEFAULT 'pawapay',
    env VARCHAR(20) NOT NULL DEFAULT 'sandbox',
    api_token_enc TEXT NULL,
    token_hint VARCHAR(32) NOT NULL DEFAULT '',
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    customer_message VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Referral',
    deposits_enabled TINYINT(1) NOT NULL DEFAULT 1,
    subscription_fee_rwf INT NOT NULL DEFAULT 1000,
    deposit_message VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Card',
    updated_by VARCHAR(255) NOT NULL DEFAULT '',
    updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Server-only member card registration payment ledger (PawaPay v2 deposits + Cash).
-- customer_id is NULL while an admin PawaPay deposit is still awaiting PIN confirmation;
-- the customer row is inserted atomically ONLY once PawaPay verifies COMPLETED.
CREATE TABLE IF NOT EXISTS subscription_deposits (
    id VARCHAR(100) PRIMARY KEY,
    customer_id VARCHAR(100) NULL,
    qr_code VARCHAR(50) NOT NULL DEFAULT '',
    customer_name VARCHAR(255) NOT NULL DEFAULT '',
    amount_rwf INT NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
    payment_method VARCHAR(20) NOT NULL DEFAULT 'pawapay',
    cash_reference VARCHAR(120) NOT NULL DEFAULT '',
    initiated_by VARCHAR(255) NOT NULL DEFAULT '',
    phone VARCHAR(30) NOT NULL DEFAULT '',
    provider VARCHAR(40) NOT NULL DEFAULT '',
    pawapay_id VARCHAR(64) NULL,
    env VARCHAR(20) NOT NULL DEFAULT 'live',
    status VARCHAR(20) NOT NULL DEFAULT 'processing',
    provider_status VARCHAR(30) NOT NULL DEFAULT 'SUBMITTING',
    provider_txn_id VARCHAR(100) NOT NULL DEFAULT '',
    failure_code VARCHAR(80) NOT NULL DEFAULT '',
    failure_reason VARCHAR(500) NOT NULL DEFAULT '',
    pending_card_json TEXT NULL,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    completed_at DATETIME(3) NULL,
    UNIQUE KEY uq_deposits_pawapay (pawapay_id),
    INDEX idx_deposits_customer (customer_id, created_at),
    INDEX idx_deposits_status (status, created_at),
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT IGNORE INTO customization (id, theme_color, title, subtitle, home_h1, home_h2, home_p)
VALUES (
    'global-config', 'green',
    'Mi Advantage QR Card Scan & Shop',
    'Kigali Premium Privilege',
    'Instant Merchant Discounts',
    'QR Member Advantage System',
    'Scan your digital member card at any registered partner outlet in Kigali to instantly redeem high-value discount privileges.'
);

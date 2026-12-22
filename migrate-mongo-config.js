// Configuration for migrate-mongo (`npm run migrate:*`). Reads the same variables as the API.
try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: rely on the real environment (containers, CI).
}

if (!process.env.MONGODB_URI) {
  throw new Error('MONGODB_URI is required to run migrations');
}

const config = {
  mongodb: {
    url: process.env.MONGODB_URI,
    databaseName: process.env.MONGODB_DB_NAME || 'NutriX',
    options: { appName: 'nutrix-migrations' },
  },
  migrationsDir: 'migrations',
  changelogCollectionName: '_migrations',
  lockCollectionName: '_migrations_lock',
  // Lock expires after 5 minutes if a migration run crashes mid-way.
  lockTtl: 300,
  migrationFileExtension: '.js',
  useFileHash: false,
  moduleSystem: 'esm',
};

export default config;

import pg from 'pg';

const { builtins } = pg.types;

const types = new pg.TypeOverrides();
// Keep YYYY-MM-DD. The default is a Date at local midnight, which can shift the day.
types.setTypeParser(builtins.DATE, (value) => value);
// The default is a string. Our counts and ratios fit in a JavaScript number.
types.setTypeParser(builtins.INT8, Number);
types.setTypeParser(builtins.NUMERIC, Number);

export function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString, types });
  // Without a listener, losing an idle connection would crash the process.
  pool.on('error', (error) => console.error('Idle database connection failed', error));
  return pool;
}

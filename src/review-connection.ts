import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

type Params = Record<string, string>;
export type ReviewConnection = {
  query<T>(sql: string, params: Params): Promise<T[]>;
  close(): Promise<void>;
};

function failure(number?: number): Error {
  if (number === 50003) return new Error("ReviewDesk already has this app ID. Set its current TRANSLATIONS_API_TOKEN in your private environment.");
  if (number === 208 || number === 50002) return new Error("Expected ReviewDesk schema v1. Start ReviewDesk once and check both connections target the same database and schema.");
  return new Error(`ReviewDesk SQL Server operation failed${number ? " (" + number + ")" : ""}. Check connectivity, database, login and table permissions.`);
}

// The JS SQL driver cannot use the current Windows identity. Use Windows'
// built-in SqlClient for Integrated Security, with data passed only via stdin.
const windowsQuery = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
try {
  $connection = [System.Data.SqlClient.SqlConnection]::new($data.connection)
  if (!$connection.Database) { throw "Missing database" }
  $connection.Open()
  $command = $connection.CreateCommand()
  $command.CommandTimeout = 60
  $command.CommandText = $data.sql
  foreach ($p in $data.params.PSObject.Properties) {
    $command.Parameters.Add("@"+$p.Name, [System.Data.SqlDbType]::NVarChar, -1).Value = $p.Value
  }
  $reader = $command.ExecuteReader()
  $rows = [Collections.Generic.List[object]]::new()
  do {
    while ($reader.Read()) {
      $row = @{}
      for ($i = 0; $i -lt $reader.FieldCount; $i++) {
        $row[$reader.GetName($i)] = if ($reader.IsDBNull($i)) { $null } else { $reader.GetValue($i) }
      }
      $rows.Add($row)
    }
  } while ($reader.NextResult())
  ConvertTo-Json -InputObject $rows.ToArray() -Compress -Depth 4
} catch {
  [Console]::Error.Write($_.Exception.GetBaseException().Number)
  exit 1
} finally {
  if ($connection) { $connection.Dispose() }
}
`;

export async function openReviewConnection(connection: string): Promise<ReviewConnection> {
  if (/(?:^|;)\s*(?:Integrated Security|Trusted_Connection)\s*=\s*(?:true|yes|sspi)\s*(?:;|$)/i.test(connection)) {
    if (process.platform !== "win32") throw new Error("Windows integrated SQL authentication requires Windows. Use SQL authentication on this platform.");
    return {
      async query(sql, params) {
        const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsQuery], {
          input: JSON.stringify({ connection, sql, params }), encoding: "utf8", windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
        });
        if (result.status !== 0) throw failure(Number(result.stderr));
        return JSON.parse(result.stdout);
      },
      async close() {},
    };
  }

  const driver = createRequire(import.meta.url)("mssql");
  let pool;
  try {
    pool = new driver.ConnectionPool(connection);
    if (!pool.config.database) throw new Error();
    pool.config.requestTimeout = 60000;
    await pool.connect();
  } catch {
    await pool?.close();
    throw failure();
  }
  return {
    async query(sql, params) {
      const request = pool.request();
      for (const [name, value] of Object.entries(params)) {
        request.input(name, driver.NVarChar(driver.MAX), value);
      }
      try {
        return (await request.query(sql)).recordset ?? [];
      } catch (error) {
        throw failure((error as { number?: number }).number);
      }
    },
    close: () => pool.close(),
  };
}

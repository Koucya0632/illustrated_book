import { verifyChubu01RetentionScope } from "../lib/catalogue/publish/r2-storage";

void verifyChubu01RetentionScope(process.env).then(
  result => console.log(JSON.stringify(result, null, 2)),
  error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);

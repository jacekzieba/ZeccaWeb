import { z } from "zod";

// CSP blokuje `eval`, a Zod przy tworzeniu schematu obiektu sprawdza, czy może
// kompilować kod — przeglądarka zgłasza to jako naruszenie. Kod używany
// w przeglądarce importuje `z` stąd, żeby opcja działała przed pierwszym schematem.
z.config({ jitless: true });

export { z };

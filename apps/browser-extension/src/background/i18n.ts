import { initializeGT } from "gt-i18n";

// Shared code writes its error messages through gt-i18n, which throws until this has run: a
// failed request would then be a crash that ends the redialing. Copy here is plain English.
void initializeGT({ defaultLocale: "en" });

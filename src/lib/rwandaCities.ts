export interface RwandaCityOption {
  name: string;
  province: string;
}

export const RWANDA_PROVINCES = [
  "Kigali City",
  "Northern Province",
  "Southern Province",
  "Eastern Province",
  "Western Province",
] as const;

export const RWANDA_CITIES: readonly RwandaCityOption[] = [
  // Kigali City
  { name: "Kigali", province: "Kigali City" },
  { name: "Gasabo", province: "Kigali City" },
  { name: "Kicukiro", province: "Kigali City" },
  { name: "Nyarugenge", province: "Kigali City" },
  { name: "Remera", province: "Kigali City" },
  { name: "Kimironko", province: "Kigali City" },
  { name: "Kacyiru", province: "Kigali City" },
  { name: "Nyamirambo", province: "Kigali City" },
  { name: "Gisozi", province: "Kigali City" },
  { name: "Kanombe", province: "Kigali City" },
  { name: "Gikondo", province: "Kigali City" },
  { name: "Kabuga", province: "Kigali City" },

  // Northern Province
  { name: "Musanze", province: "Northern Province" },
  { name: "Byumba", province: "Northern Province" },
  { name: "Gicumbi", province: "Northern Province" },
  { name: "Rulindo", province: "Northern Province" },
  { name: "Gakenke", province: "Northern Province" },
  { name: "Burera", province: "Northern Province" },

  // Southern Province
  { name: "Huye", province: "Southern Province" },
  { name: "Butare", province: "Southern Province" },
  { name: "Muhanga", province: "Southern Province" },
  { name: "Gitarama", province: "Southern Province" },
  { name: "Nyanza", province: "Southern Province" },
  { name: "Ruhango", province: "Southern Province" },
  { name: "Kamonyi", province: "Southern Province" },
  { name: "Nyamagabe", province: "Southern Province" },
  { name: "Gisagara", province: "Southern Province" },
  { name: "Nyaruguru", province: "Southern Province" },

  // Eastern Province
  { name: "Rwamagana", province: "Eastern Province" },
  { name: "Kayonza", province: "Eastern Province" },
  { name: "Nyagatare", province: "Eastern Province" },
  { name: "Nyamata", province: "Eastern Province" },
  { name: "Bugesera", province: "Eastern Province" },
  { name: "Gatsibo", province: "Eastern Province" },
  { name: "Ngoma", province: "Eastern Province" },
  { name: "Kibungo", province: "Eastern Province" },
  { name: "Kirehe", province: "Eastern Province" },

  // Western Province
  { name: "Rubavu", province: "Western Province" },
  { name: "Gisenyi", province: "Western Province" },
  { name: "Rusizi", province: "Western Province" },
  { name: "Cyangugu", province: "Western Province" },
  { name: "Karongi", province: "Western Province" },
  { name: "Kibuye", province: "Western Province" },
  { name: "Nyabihu", province: "Western Province" },
  { name: "Ngororero", province: "Western Province" },
  { name: "Rutsiro", province: "Western Province" },
  { name: "Nyamasheke", province: "Western Province" },
] as const;

export function findRwandaProvince(cityName: string): string {
  const clean = cityName.trim().toLowerCase();
  const match = RWANDA_CITIES.find((c) => c.name.toLowerCase() === clean);
  return match?.province || "";
}

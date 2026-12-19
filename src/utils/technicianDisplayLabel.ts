/** A roster entry can be eligible for assignment even when profile naming data is absent. */
export function technicianDisplayLabel(displayName: string | null | undefined): string {
  const name = displayName?.trim();
  return name || 'Technician (name not set)';
}

/** Permission metadata emitted by the Runtime for an already visible object. */

export interface OntologyPermissionNotice {
  readonly projectId: string
  readonly objectId: string
  readonly objectLabel: string
  readonly rowsRestricted: boolean
  readonly hiddenFields: boolean
  readonly canRequest: boolean
  readonly fields: readonly { readonly id: string; readonly label: string; readonly level: 'masked' | 'schema' }[]
}

/**
 * Read Runtime or recorded tool metadata without treating it as a navigation URL.
 * @param value - optional permission metadata from the Runtime.
 * @returns verified metadata when an effective restriction is present.
 */
export function readOntologyPermissionNotice(value: unknown): OntologyPermissionNotice | undefined {
  if (typeof value !== 'object' || value === null) return
  const projectId: unknown = Reflect.get(value, 'projectId')
  const objectId: unknown = Reflect.get(value, 'objectId')
  const objectLabel: unknown = Reflect.get(value, 'objectLabel')
  const rowsRestricted: unknown = Reflect.get(value, 'rowsRestricted')
  const hiddenFields: unknown = Reflect.get(value, 'hiddenFields')
  const canRequest: unknown = Reflect.get(value, 'canRequest')
  const rawFields: unknown = Reflect.get(value, 'fields')
  if (typeof projectId !== 'string' || !projectId || projectId.length > 128 || typeof objectId !== 'string' || !objectId || objectId.length > 128
    || typeof objectLabel !== 'string' || typeof rowsRestricted !== 'boolean' || typeof hiddenFields !== 'boolean'
    || typeof canRequest !== 'boolean' || !Array.isArray(rawFields)) return
  const fields: Array<OntologyPermissionNotice['fields'][number]> = []
  for (const field of rawFields) {
    if (typeof field !== 'object' || field === null) return
    const id: unknown = Reflect.get(field, 'id')
    const label: unknown = Reflect.get(field, 'label')
    const level: unknown = Reflect.get(field, 'level')
    if (typeof id !== 'string' || !id || id.length > 128 || typeof label !== 'string' || (level !== 'masked' && level !== 'schema')) return
    fields.push({ id, label, level })
  }
  if (!rowsRestricted && !hiddenFields && fields.length === 0) return
  return { projectId, objectId, objectLabel, rowsRestricted, hiddenFields, fields, canRequest }
}

-- Requests whose addressed_to names no party. A filer meaning "open to
-- anyone" sometimes wrote that in addressed_to instead of leaving it out, and
-- the request read "asked of Open to anyone", was counted as put to a
-- particular party, and took the state `addressed`. Filing and revising now
-- read such words as no party (request-service.ts, addressedParty); this
-- corrects the rows written before, with the same words matched whole.
UPDATE requests
   SET addressed_to = NULL,
       state = CASE WHEN state = 'addressed' THEN 'open' ELSE state END,
       updated_at = now()
 WHERE asked_of_face_id IS NULL
   AND addressed_to IS NOT NULL
   AND btrim(regexp_replace(regexp_replace(lower(addressed_to), '[.!"''()]', '', 'g'), '\s+', ' ', 'g'))
       ~ '^(?:it is |this is )?(?:open(?: to (?:anyone|anybody|everyone|everybody|all|the public|any party|any one))?|anyone|anybody|everyone|everybody|all|the public|any party|none|no one|nobody|nobody in particular|no one in particular|n/?a|unaddressed|not addressed|unspecified)(?: (?:who|that|able) .*)?$';

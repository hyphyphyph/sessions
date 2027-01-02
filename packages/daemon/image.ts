import { createHash } from 'node:crypto'

/** The image of boxes, which is built on each machine. */
export const CONTAINERFILE = `FROM docker.io/library/node:26-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssh-client && rm -rf /var/lib/apt/lists/*
`
/** Another content is another image, so an update of JibJarb builds it again. */
export const imageTag = () => 'localhost/jibjarb-box:' + createHash('sha256').update(CONTAINERFILE).digest('hex').slice(0, 12)

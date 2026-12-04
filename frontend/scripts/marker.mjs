import { mkdirSync, writeFileSync } from 'node:fs'
import aruco from 'js-aruco2'

const destination = new URL('../public/markers/', import.meta.url)
mkdirSync(destination, { recursive: true })
const dictionary = new aruco.AR.Dictionary('ARUCO_MIP_36h12')
writeFileSync(new URL('aruco-42.svg', destination), dictionary.generateSVG(42))
writeFileSync(new URL('aruco-61.svg', destination), dictionary.generateSVG(61))

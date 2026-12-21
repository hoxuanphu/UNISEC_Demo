import type { GuideContent } from './index';

export const en: GuideContent = {
  "title": "User guide",
  "topicsLabel": "Topics",
  "close": "Close guide",
  "fullImage": "View the full guide image",
  "previous": "Previous topic",
  "next": "Next topic",
  "stepOf": "Topic {n} of {total}",
  "topics": [
    {
      "id": "response",
      "audience": "manager",
      "title": "Read the situation",
      "image": "guide/response.jpg",
      "steps": [
        {
          "icon": "history",
          "title": "Check area and data time",
          "text": "Select the incident name in the header to see its area, sources and data time. Satellite acquisition time and report submission time can differ."
        },
        {
          "icon": "people",
          "title": "Open work that needs attention",
          "text": "In Incident, select a landslide report, household or device to inspect its record. Roads, Communities and Rescue open the corresponding work lists."
        },
        {
          "icon": "route",
          "title": "Assess access",
          "text": "Select a community or road section to inspect its condition, evidence and related roads. No blockage reported does not mean access has been verified."
        },
        {
          "icon": "settings",
          "title": "Account and settings",
          "text": "Account in the header contains user details and Switch role. Settings contains language, theme, font and this guide."
        }
      ]
    },
    {
      "id": "map",
      "audience": "manager",
      "title": "Map and directions",
      "image": "guide/map.jpg",
      "steps": [
        {
          "icon": "fit",
          "title": "Start with the 2D map",
          "text": "The app opens in 2D. Drag to pan, use the zoom buttons or scroll the mouse wheel. Fit area brings the operational data back into view."
        },
        {
          "icon": "area",
          "title": "Use the overview",
          "text": "Open Overview in the lower corner. Its solid frame shows the main map view. Click inside it to pan without changing zoom. Larger overview panel changes panel size only. Outside available data, the app keeps the current view and explains why."
        },
        {
          "icon": "route",
          "title": "Plan between two points",
          "text": "Open Directions and select start and destination, or pick points on the map. Enable Avoid blocked sections. Dotted connections to the network are unverified approaches; the distance shown counts mapped roads only."
        },
        {
          "icon": "layers",
          "title": "Choose the layers you need",
          "text": "Layers groups run from points and roads to areas, overlays and the basemap. Select optical or SAR imagery under Image overlay; the basemap stays below it. Check dates and sources before comparison."
        },
        {
          "icon": "ruler",
          "title": "Measure and inspect terrain",
          "text": "Open Tools to measure distance or area, read coordinates or draw GIS features in 2D. Choose 3D for terrain inspection; hold Ctrl and drag to tilt or rotate."
        },
        {
          "icon": "people",
          "title": "Read rescue information",
          "text": "Highlighted areas around a team represent recorded locations and tracks. They do not establish that the whole area has been surveyed or a road is passable. Select a team or household for its specific record."
        }
      ]
    },
    {
      "id": "reports",
      "audience": "manager",
      "title": "Photos and report review",
      "image": "guide/reports.jpg",
      "steps": [
        {
          "icon": "image",
          "title": "Open incoming reports",
          "text": "Select Reports in the header. Open a report to inspect its description, photos and location. Select a photo to enlarge it; Escape closes the photo before the record."
        },
        {
          "icon": "location",
          "title": "Compare location and capture time",
          "text": "Available capture time and photo GPS are shown for comparison. Photo GPS may mark the photographer rather than the landslide. Ask the sender when evidence is missing."
        },
        {
          "icon": "check",
          "title": "Save the review",
          "text": "Under Review report, choose a result and save. Explain what needs clarification when information is incomplete. Reviewing a report does not automatically change road status."
        },
        {
          "icon": "area",
          "title": "Link areas and roads",
          "text": "Choose Edit in GIS to map an area or update links. Keep the observation point, landslide extent and road-access assessment separate."
        }
      ]
    },
    {
      "id": "gis",
      "audience": "manager",
      "title": "GIS data",
      "image": "guide/gis.jpg",
      "steps": [
        {
          "icon": "polygon",
          "title": "Choose the right task",
          "text": "Open Tools, then GIS. Data manages points, imported files and places. Landslide areas manages extents and reports. Roads is for inspecting and updating road-section conditions."
        },
        {
          "icon": "plus",
          "title": "Import and manage data",
          "text": "Under Data, use Add point or Import data for KML, GeoJSON or WKT. Search by name, filter source files and select multiple features when needed. A reference point is not a verified incident."
        },
        {
          "icon": "area",
          "title": "Map landslide areas",
          "text": "Choose Map potential area or Map landslide scar. Draw the extent and record its source, evidence and review level. Link relevant roads; pick section ends for a partial impact."
        },
        {
          "icon": "edit",
          "title": "Edit features and road conditions",
          "text": "Select a feature from the list or map. Edit its name, coordinates, extent or links in its record. Update road status separately under Roads after checking evidence; an area alone does not establish blockage."
        },
        {
          "icon": "layers",
          "title": "Keep the map clear",
          "text": "Display contains grouped or individual points and the response roads and places switch. Open a group to inspect its members. Display settings do not alter original coordinates."
        },
        {
          "icon": "check",
          "title": "Apply the whole draft",
          "text": "Saving an individual edit updates the GIS draft. Select Apply changes, review every listed change and confirm. Undo/Redo correct mistakes; Discard draft returns to the applied data."
        }
      ]
    },
    {
      "id": "imagery",
      "audience": "manager",
      "title": "Find satellite imagery",
      "image": "guide/imagery.jpg",
      "steps": [
        {
          "icon": "search",
          "title": "Open imagery search",
          "text": "In GIS, open Data and select Find satellite imagery. The search area, filters and results share one screen. Back returns to Data and keeps your session choices."
        },
        {
          "icon": "polygon",
          "title": "Set the search area",
          "text": "Use an existing area, Draw search area or Draw rectangle. Confirm a change to the current area. The pencil renames it; Edit boundary changes its extent. On a phone, finishing a drawing returns to search."
        },
        {
          "icon": "image",
          "title": "Filter and select scenes",
          "text": "Choose a collection and UTC date range, then Search imagery. Cloud filtering applies to optical scenes. Select a result to inspect metadata; tick scenes to keep for comparison."
        },
        {
          "icon": "area",
          "title": "Understand image footprints",
          "text": "Save footprints to layers adds scene boundaries without downloading raster imagery. Check footprint coverage measures overlap with the search area, without excluding clouds or missing pixels."
        },
        {
          "icon": "layers",
          "title": "Display optical or SAR rasters",
          "text": "To display available rasters, use Overlay in the GIS toolbar or Image overlay in the response map Layers. Select the source, date and an available SAR channel. Image colours alone do not establish road blockage."
        }
      ]
    },
    {
      "id": "save",
      "audience": "manager",
      "title": "Save and export",
      "image": "guide/save.jpg",
      "steps": [
        {
          "icon": "check",
          "title": "Separate saving from applying",
          "text": "GIS edits do not change the response map until the whole draft is applied. When leaving with changes, apply them, discard the draft or return to editing."
        },
        {
          "icon": "download",
          "title": "Export GIS data",
          "text": "Open Export data at the bottom of the GIS panel, select all features or the AOI, then GeoJSON/KML. Review the feature count and select Download file. A GIS export does not replace original-photo backups."
        },
        {
          "icon": "download",
          "title": "Export an assessment",
          "text": "In a community record with access options, use Export assessment to preview and download the result. Check data time and evidence before sharing."
        },
        {
          "icon": "info",
          "title": "Use offline data and back up",
          "text": "The offline package contains prepared data and cannot receive new warnings without connectivity. The current web app stores reports and edits in this browser. Keep original photos and export data before clearing browser storage or changing devices."
        }
      ]
    },
    {
      "id": "residentRoads",
      "audience": "resident",
      "title": "Road information",
      "image": "guide/resident-roads.jpg",
      "steps": [
        {
          "icon": "map",
          "title": "Open the map or directions",
          "text": "The bottom bar contains Map, Directions, Report an observation and My reports. Open Directions to select start and destination. In the commune shows local roads and places; Main road shows village access."
        },
        {
          "icon": "route",
          "title": "Inspect the suggested route",
          "text": "Select start and destination, or Your location, then View on map. Blue is the selected route. Dotted connections do not establish an actual approach path."
        },
        {
          "icon": "blocked",
          "title": "Read road warnings",
          "text": "A red circle with a white bar marks a blocked section. A yellow triangle warns of a condition to check. Tap the symbol or landslide area for details. Ask the local coordinator or rescue team before travelling through a warning."
        },
        {
          "icon": "fit",
          "title": "Fit the route and locate yourself",
          "text": "Pinch to zoom. Fit map brings the route into view; the location button reads your device position with permission. Tap the information panel below the map to inspect route details."
        }
      ]
    },
    {
      "id": "residentReport",
      "audience": "resident",
      "title": "Send photos and reports",
      "image": "guide/resident-report.jpg",
      "steps": [
        {
          "icon": "image",
          "title": "Add photos",
          "text": "Open Report an observation. Take a photo if supported, or select up to 3 photos from your device. Capture the road condition and surroundings when you can do so from a safe place."
        },
        {
          "icon": "location",
          "title": "Check where it happened",
          "text": "Check location and time read from the photos. If information is missing or wrong, use My location, choose on the map or select a village. The photo location can differ from where the event happened."
        },
        {
          "icon": "edit",
          "title": "Describe what you saw",
          "text": "Briefly describe rocks, water or fallen trees and whether people or vehicles can pass. You can record audio on supported devices. Check the observation time before saving."
        },
        {
          "icon": "check",
          "title": "Save the report",
          "text": "Select Send report and check My reports. The current web app saves on this device; a successful local save does not confirm that a coordinator has received it."
        }
      ]
    },
    {
      "id": "residentMine",
      "audience": "resident",
      "title": "Track your reports",
      "image": "guide/resident-mine.jpg",
      "steps": [
        {
          "icon": "history",
          "title": "Read saved reports",
          "text": "Open My reports and select an entry to read its photos, description and saved location. This list belongs to the current account in this browser."
        },
        {
          "icon": "check",
          "title": "Read review results",
          "text": "Check Awaiting review, Reviewed, More information needed or Not used and any reviewer note. A reviewed report does not mean the road has reopened."
        },
        {
          "icon": "edit",
          "title": "Add information when allowed",
          "text": "If editing is available, open Edit observation, add photos or details and save. The updated report returns to review. Keep original photos and back up before clearing browser storage."
        }
      ]
    }
  ]
};

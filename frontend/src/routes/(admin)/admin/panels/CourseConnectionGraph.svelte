<!--
  @component
  Draws a course event's associations as a graph, following them out as far as
  "Depth" says: each step fetches one more event's associations. The elements
  drawn also go to the History.

  **Calls** `GET /admin/for_course` once, and `GET /admin/course_event/associations`
  once per event visited.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import cytoscape from "cytoscape";

  let courseID = $state("");
  let courseEventID = $state("");

  interface CourseEventAssociation {
    name: string;
    course_event_id: string;
  }

  interface CourseEvent {
    id: string;
    name: string;
    released_at: string;
    time_zone: string;
    available: boolean;
  }

  let total_responses: Array<CourseEventAssociation>;

  let event_mapping: Map<string, string> = new Map();

  let depth = $state(1);

  async function getAssociatedItems(
    courseEventID: string
  ): Promise<CourseEventAssociation[]> {
    const total_responses: Array<CourseEventAssociation> =
      [];
    const associate_course_events = await request(
      "courseEventAssociations",
      "query",
      {
        courseEventIdStr: courseEventID,
      }
    );

    const associate_course_events_json = JSON.stringify(
      associate_course_events
    );
    const parsed_associate_course_events = JSON.parse(
      associate_course_events_json
    );
    const course_event_associations: CourseEventAssociation[] =
      parsed_associate_course_events.associations;

    total_responses.push(...course_event_associations);

    return total_responses;
  }

  let nodes: Set<string> = new Set();

  const colors = [
    "#FF5733",
    "#33FF57",
    "#3357FF",
    "#FF33A1",
    "#A133FF",
    "#33FFF5",
    "#FF8C33",
    "#8CFF33",
    "#FF3333",
  ];

  const COURSE_EVENT_COLOR = "#a8a032";

  let color_ind = 0;

  function createNodesAndEdges(
    src: CourseEventAssociation,
    neighbors: Array<CourseEventAssociation>
  ): any[] {
    const data = [];

    const color = colors[color_ind];
    color_ind = (color_ind + 1) % colors.length;

    if (!nodes.has(src.course_event_id)) {
      nodes.add(src.course_event_id);
      data.push({
        data: {
          id: src.course_event_id,
          label: src.name,
          color: COURSE_EVENT_COLOR,
        },
      });
    }

    neighbors.map((neighbor) => {
      if (!nodes.has(neighbor.course_event_id)) {
        nodes.add(neighbor.course_event_id);
        data.push({
          data: {
            id: neighbor.course_event_id,
            label: neighbor.name,
            color: COURSE_EVENT_COLOR,
          },
        });
      }
      data.push({
        data: {
          id: `${neighbor.course_event_id}-${src.course_event_id}`,
          source: neighbor.course_event_id,
          target: src.course_event_id,
          color: color,
        },
      });
    });

    return data;
  }

  const execute = async (add: AddHistory) => {
    total_responses = [];
    event_mapping = new Map();
    nodes = new Set();

    const courses = await request("courseEventsForCourse", "query", {
      courseIdStr: courseID,
    });

    const courses_json = JSON.stringify(courses);
    const parsed_courses = JSON.parse(courses_json);
    parsed_courses.forEach((course: CourseEvent) => {
      event_mapping.set(course.id, course.name);
    });

    const q: string[] = [courseEventID];
    const seenIds: Set<string> = new Set();

    let total_graph: any[] = [];

    let iterations = 0;

    while (q.length > 0) {
      if (iterations >= depth) {
        break;
      }
      const courseEventID = q.shift();
      iterations += 1;
      if (courseEventID === undefined) {
        break;
      }

      if (seenIds.has(courseEventID)) {
        continue;
      }
      seenIds.add(courseEventID);

      const total_responses = await getAssociatedItems(courseEventID);

      let course_name: string = courseEventID;
      if (event_mapping.get(courseEventID) !== undefined) {
        course_name = event_mapping.get(courseEventID)!;
      }

      const graphElements = createNodesAndEdges(
        { name: course_name, course_event_id: courseEventID },
        total_responses
      );

      total_graph.push(...graphElements);

      total_responses.forEach((response) => {
        if ("course_event_id" in response) {
          q.push(response.course_event_id);
        }
      });
    }

    add(`Graph for course event ${courseEventID}`, total_graph);

    const cy = cytoscape({
      container: document.getElementById("cy"), // container to render in

      elements: total_graph,

      style: [
        // the stylesheet for the graph
        {
          selector: "node",
          style: {
            "background-color": "data(color)",
            label: "data(label)",
          },
        },
        {
          selector: "edge",
          style: {
            width: 3,
            "line-color": "data(color)",
            "target-arrow-color": "#ccc",
            "target-arrow-shape": "triangle",
            "curve-style": "bezier",
          },
        },
      ],
      layout: {
        // name: "grid",
        // rows: Number(total_graph.length / 8),
        name: "cose",
        idealEdgeLength: () => 100,
        nodeOverlap: 20,
        refresh: 20,
        fit: true,
        padding: 30,
        randomize: true,
        componentSpacing: 200,
        nodeRepulsion: () => 1000000,
        edgeElasticity: () => 100,
        nestingFactor: 5,
        gravity: 60,
        numIter: 1000,
        initialTemp: 200,
        coolingFactor: 0.95,
        minTemp: 1.0,
      },
    });
  };

  const depthMax = 10;
</script>

<Executor {execute} action="Draw">
  <div class="p-2">
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
    <div>
      <label for="range" class="text-xs">Depth: {depth}</label>
      <input
        type="range"
        min="0"
        max={depthMax}
        bind:value={depth}
        class="range"
        step="1"
      />
      <div class="flex w-full justify-between px-2 text-xs">
        {#each Array.from({ length: depthMax + 1 }, (_, i) => i + 1) as i}
          <span>|</span>
        {/each}
      </div>
    </div>
    <div id="cy"></div>
  </div></Executor
>

<style>
  #cy {
    width: 100%;
    height: 500px;
    border: 2px solid #000;
    display: flex;
    justify-content: center;
    align-items: center;
  }
</style>

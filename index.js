const path = require("path");
const express = require("express");
const cors = require("cors");
const axios = require("axios");
Object.assign(axios.defaults.headers.common, {
  "User-Agent": "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
  "Upgrade-Insecure-Requests": "1"
});
const cheerio = require("cheerio");
const apicache = require("apicache");

const app = express();
app.use(express.static(path.join(__dirname, "public")));
let cache = apicache.options({ statusCodes: { include: [200] } }).middleware;
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const BASE_URL = "https://otakudesu.blog";

const fetchHtml = async (url, retries = 0) => {
  for (let i = 0; i <= retries; i++) {
    try {
      if (process.env.SCRAPER_KEY) {
        return await axios.get("https://api.scraperapi.com", {
          params: { api_key: process.env.SCRAPER_KEY, url },
          timeout: 25000
        });
      }
      return await axios.get(url, { timeout: 25000 });
    } catch (err) {
      if (i === retries) throw err;
    }
  }
};

// Home (Ongoing & Completed)
app.get("/api/home", cache("5 minutes"), async (req, res) => {
    try {
        const response = await fetchHtml(`${BASE_URL}/`);
        const $ = cheerio.load(response.data);

        const ongoing = [];
        $(".venz").eq(0).find("ul > li").each((i, el) => {
            const title = $(el).find(".jdlflm").text();
            const endpoint = $(el).find(".thumb > a").attr("href").replace(/^https?:\/\/[^/]+\/anime\//, "").replace(/\/+$/, "");
            const thumb = $(el).find(".thumbz > img").attr("src");
            const episode = $(el).find(".epz").text().trim();
            const upload_on = $(el).find(".newnime").text().trim();
            const day_updated = $(el).find(".epztipe").text().trim();

            ongoing.push({ title, endpoint, thumb, episode, upload_on, day_updated });
        });

        const completed = [];
        $(".venz").eq(1).find("ul > li").each((i, el) => {
            const title = $(el).find(".jdlflm").text();
            const endpoint = $(el).find(".thumb > a").attr("href").replace(/^https?:\/\/[^/]+\/anime\//, "").replace(/\/+$/, "");
            const thumb = $(el).find(".thumbz > img").attr("src");
            const episode = $(el).find(".epz").text().trim();
            const upload_on = $(el).find(".newnime").text().trim();
            const score = $(el).find(".epztipe").text().trim();

            completed.push({ title, endpoint, thumb, episode, upload_on, score });
        });

        res.json({
            status: true,
            message: "Berhasil mengambil data home",
            ongoing_anime: ongoing,
            complete_anime: completed
        });
    } catch (error) {
        console.error(error);
        res.set("Cache-Control", "no-store").status(500).json({ status: false, message: "Terjadi kesalahan pada server" , error: error.message});
    }
});

// Search Anime
app.get("/api/search/:query", cache("5 minutes"), async (req, res) => {
    try {
        const query = req.params.query;
        const response = await fetchHtml(`${BASE_URL}/?s=${query}&post_type=anime`);
        const $ = cheerio.load(response.data);

        const results = [];
        $(".chivsrc > li").each((i, el) => {
            const title = $(el).find("h2 > a").text();
            const endpoint = $(el).find("h2 > a").attr("href").replace(/^https?:\/\/[^/]+\/anime\//, "").replace(/\/+$/, "");
            const thumb = $(el).find("img").attr("src");
            
            let genres = [];
            $(el).find(".set").eq(0).find("a").each((j, el2) => {
                genres.push($(el2).text());
            });

            const status = $(el).find(".set").eq(1).text().replace("Status : ", "").trim();
            const rating = $(el).find(".set").eq(2).text().replace("Rating : ", "").trim();

            results.push({ title, endpoint, thumb, genres, status, rating });
        });

        res.json({
            status: true,
            message: `Berhasil mencari anime: ${query}`,
            search_results: results
        });
    } catch (error) {
        console.error(error);
        res.set("Cache-Control", "no-store").status(500).json({ status: false, message: "Terjadi kesalahan pada server" , error: error.message});
    }
});

// Anime Details
app.get("/api/anime/:endpoint", cache("5 minutes"), async (req, res) => {
    try {
        const endpoint = req.params.endpoint;
        const response = await fetchHtml(`${BASE_URL}/anime/${endpoint}`);
        const $ = cheerio.load(response.data);

        const title = $(".jdlrx > h1").text().trim();
        const thumb = $(".fotoanime > img").attr("src");
        const synopsis = $(".sinopc > p").map((i, el) => $(el).text()).get().join("\n");

        const info = {};
        $(".infozingle > p").each((i, el) => {
            const split = $(el).text().split(":");
            if (split.length > 1) {
                const key = split[0].trim().toLowerCase().replace(" ", "_");
                const val = split.slice(1).join(":").trim();
                info[key] = val;
            }
        });

        const episode_list = [];
        $(".episodelist").eq(1).find("ul > li").each((i, el) => {
            const eps_title = $(el).find("a").text().trim();
            const eps_endpoint = $(el).find("a").attr("href").replace(/^https?:\/\/[^/]+\/episode\//, "").replace(/\/+$/, "");
            const date = $(el).find(".zeebr").text().trim();
            episode_list.push({ title: eps_title, endpoint: eps_endpoint, date });
        });

        res.json({
            status: true,
            message: "Berhasil mengambil detail anime",
            anime_detail: {
                title,
                thumb,
                synopsis,
                ...info,
                episode_list
            }
        });
    } catch (error) {
        console.error(error);
        res.set("Cache-Control", "no-store").status(500).json({ status: false, message: "Terjadi kesalahan pada server" , error: error.message});
    }
});

// Episode Details & Streaming links
app.get("/api/episode/:endpoint", cache("10 minutes"), async (req, res) => {
    try {
        const endpoint = req.params.endpoint;
        const response = await fetchHtml(`${BASE_URL}/episode/${endpoint}`);
        const $ = cheerio.load(response.data);

        const title = $(".venutama h1").text().trim();
        const stream_link = $("#lightsVideo iframe").attr("src");

        const downloads = [];
        $(".download ul li").each((i, el) => {
            const quality = $(el).find("strong").text().trim();
            const size = $(el).find("i").text().trim();
            
            const links = [];
            $(el).find("a").each((j, el2) => {
                links.push({
                    server: $(el2).text().trim(),
                    url: $(el2).attr("href")
                });
            });

            downloads.push({ quality, size, links });
        });

        res.json({
            status: true,
            message: "Berhasil mengambil detail episode",
            episode_detail: {
                title,
                stream_link,
                downloads
            }
        });
    } catch (error) {
        console.error(error);
        res.set("Cache-Control", "no-store").status(500).json({ status: false, message: "Terjadi kesalahan pada server" , error: error.message});
    }
});

// Default route
app.get("/", (req, res) => {
    res.json({
        status: true,
        message: "Otakudesu API is Running. Tolong gunakan API ini dengan bijak dan pertimbangkan untuk meminta izin kepada pihak Otakudesu.",
        endpoints: {
            home: "/api/home",
            search: "/api/search/:query",
            anime_details: "/api/anime/:endpoint",
            episode: "/api/episode/:endpoint"
        }
    });
});

app.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
});

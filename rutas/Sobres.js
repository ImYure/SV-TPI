
const router = require("express").Router();

const db = require("../db/conexion");
const verificarToken = require("../middleware/middleware");
const verificarAdmin = require("../middleware/verificarAdmin");
const multer = require("multer");
const path = require("path");
const fs = require("fs");

const carpetaImagenes = path.join(__dirname, "..", "imagenes", "sobres");

const almacenamiento = multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, carpetaImagenes),
    filename: (_req, file, callback) => {
        const extension = path.extname(file.originalname).toLowerCase();
        callback(null, `sobre-${Date.now()}${extension}`);
    }
});

const subirImagen = multer({
    storage: almacenamiento,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, callback) => {
        const permitidas = [".jpg", ".jpeg", ".png", ".webp", ".gif", ".jfif", ".avif"];
        if (permitidas.includes(extension)) return callback(null, true);
        callback(new Error("Formato de imagen no permitido."));
    }
});

function leerCartas(body) {
    if (Array.isArray(body.cartas)) return body.cartas;
    if (typeof body.cartas === "string") {
        try { return JSON.parse(body.cartas); } catch (_error) { return null; }
    }
    return null;
}

async function validarCartasDeCategoria(conexion, cartas, categoriaId) {
    //solo las cartas pasan
    if (!Array.isArray(cartas) || cartas.length === 0) {
        return "Seleccioná al menos una carta para el sobre.";
    }

    const ids = cartas.map(carta => Number(carta.id));
    //
    if (ids.some(id => !Number.isInteger(id) || id <= 0)) {
        return "Los identificadores de las cartas no son válidos.";
    }
    //Evitamos cartas repetidas
    if (new Set(ids).size !== ids.length) {
        return "No se pueden repetir cartas en la lista.";
    }

    const placeholders = ids.map(() => "?").join(",");
    
    const [encontradas] = await conexion.query(
        `SELECT id, categoria_id FROM cartas WHERE id IN (${placeholders})`, ids
    );

    if (encontradas.length !== ids.length) {
        return "Una o más cartas seleccionadas ya no existen.";
    }
    if (encontradas.some(carta => Number(carta.categoria_id) !== Number(categoriaId))) {
        return "Todas las cartas del sobre deben pertenecer a la categoría seleccionada.";
    }
    return null;
}


// OBTENER TODOS LOS SOBRES

router.get("/", async function (req, res) {
    try {
        const [sobresDB] = await db.query(`
            SELECT
                s.id,
                s.nombre,
                s.descripcion,
                s.precio,
                s.cantidad_carta,
                s.categoria_id,
                s.imagen,
                c.nombre AS categoria,
                sc.cartas_id,
                ca.nombre AS nombre_carta
            FROM sobres s
            LEFT JOIN categoria c ON s.categoria_id = c.id
            LEFT JOIN sobres_cartas sc ON s.id = sc.sobres_id
            LEFT JOIN cartas ca ON sc.cartas_id = ca.id
            ORDER BY s.id
        `);

        const sobres = {};

        sobresDB.forEach(function (fila) {
            if (!sobres[fila.id]) {
                sobres[fila.id] = {
                    id: fila.id,
                    nombre: fila.nombre,
                    descripcion: fila.descripcion,
                    precio: fila.precio,
                    cantidad_carta: fila.cantidad_carta,
                    categoria_id: fila.categoria_id,
                    categoria: fila.categoria,
                    imagen: fila.imagen,
                    cartas: []
                };
            }

            if (fila.cartas_id) {
                sobres[fila.id].cartas.push({
                    id: fila.cartas_id,
                    nombre: fila.nombre_carta
                });
            }
        });

        res.json({
            sobres: Object.values(sobres)
        });

    } catch (error) {
        console.error("Error al obtener sobres:", error);

        res.status(500).json({
            mensaje: "Error al obtener los sobres"
        });
    }
});


// ==========================================
// CREAR SOBRE (ADMINISTRADOR)
// ==========================================

router.post("/", verificarToken, verificarAdmin, subirImagen.single("imagen"), async function (req, res) {

    const {
        nombre,
        descripcion,
        precio,
        cantidad_carta,
        categoria_id,
        imagen,
    } = req.body;
    const cartas = leerCartas(req.body);
    const nombreImagen = req.file ? req.file.filename : (imagen || null);

    if (
        !nombre ||
        precio === undefined ||
        cantidad_carta === undefined ||
        !categoria_id ||
        !Array.isArray(cartas) ||
        cartas.length === 0
    ) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({
            mensaje: "Faltan datos para crear el sobre"
        });
    }

    if (
        !Number.isFinite(Number(precio)) ||
        Number(precio) < 0 ||
        !Number.isInteger(Number(cantidad_carta)) ||
        Number(cantidad_carta) <= 0 ||
        Number(cantidad_carta) > 30
    ) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({
            mensaje: "El precio o la cantidad de cartas no son válidos"
        });
    }

    const conexion = await db.getConnection();

    try {
        const errorValidacion = await validarCartasDeCategoria(conexion, cartas, categoria_id);
        if (errorValidacion) {
            if (req.file) fs.unlink(req.file.path, () => {});
            return res.status(400).json({ mensaje: errorValidacion });
        }

        await conexion.beginTransaction();

        const [resultado] = await conexion.query(
            `INSERT INTO sobres
            (nombre, descripcion, precio, cantidad_carta, categoria_id, imagen)
            VALUES (?, ?, ?, ?, ?, ?)`,
            [
                nombre,
                descripcion || "",
                precio,
                cantidad_carta,
                categoria_id,
                nombreImagen
            ]
        );

        const sobreId = resultado.insertId;

        for (const carta of cartas) {
            await conexion.query(
                `INSERT INTO sobres_cartas
                (sobres_id, cartas_id, probabilidad)
                VALUES (?, ?, 0)`,
                [
                    sobreId,
                    carta.id
                ]
            );
        }

        await conexion.commit();

        res.status(201).json({
            mensaje: "Sobre creado correctamente",
            id: sobreId
        });

    } catch (error) {
        await conexion.rollback();
        if (req.file) fs.unlink(req.file.path, () => {});

        console.error("Error al crear sobre:", error);

        res.status(500).json({
            mensaje: "Error al crear el sobre"
        });

    } finally {
        conexion.release();
    }
});


// ==========================================
// MODIFICAR SOBRE (ADMINISTRADOR)
// ==========================================

router.put("/:id", verificarToken, verificarAdmin, subirImagen.single("imagen"), async function (req, res) {

    const { id } = req.params;

    const {
        nombre,
        descripcion,
        precio,
        cantidad_carta,
        categoria_id,
        imagen,
    } = req.body;
    const cartas = leerCartas(req.body);
    const nombreImagen = req.file ? req.file.filename : (imagen || null);

    if (
        !nombre ||
        precio === undefined ||
        cantidad_carta === undefined ||
        !categoria_id
    ) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({
            mensaje: "Faltan datos para modificar el sobre"
        });
    }

    if (
        !Number.isFinite(Number(precio)) ||
        Number(precio) < 0 ||
        !Number.isInteger(Number(cantidad_carta)) ||
        Number(cantidad_carta) <= 0 ||
        Number(cantidad_carta) > 30
    ) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({
            mensaje: "El precio o la cantidad de cartas no son válidos"
        });
    }

    if (!Array.isArray(cartas) || cartas.length === 0) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({ mensaje: "Seleccioná al menos una carta para el sobre." });
    }

    const conexion = await db.getConnection();

    try {
        const errorValidacion = await validarCartasDeCategoria(conexion, cartas, categoria_id);
        if (errorValidacion) {
            if (req.file) fs.unlink(req.file.path, () => {});
            return res.status(400).json({ mensaje: errorValidacion });
        }

        await conexion.beginTransaction();

        const [imagenAnterior] = await conexion.query(
            "SELECT imagen FROM sobres WHERE id = ? FOR UPDATE", [id]
        );

        if (imagenAnterior.length === 0) {
            await conexion.rollback();
            if (req.file) fs.unlink(req.file.path, () => {});
            return res.status(404).json({ mensaje: "No se encontró el sobre" });
        }

        const [resultado] = await conexion.query(
            `UPDATE sobres
            SET nombre = ?,
                descripcion = ?,
                precio = ?,
                cantidad_carta = ?,
                categoria_id = ?,
                imagen = COALESCE(?, imagen)
            WHERE id = ?`,
            [
                nombre,
                descripcion || "",
                precio,
                cantidad_carta,
                categoria_id,
                nombreImagen,
                id
            ]
        );

        if (Array.isArray(cartas)) {

            await conexion.query(
                "DELETE FROM sobres_cartas WHERE sobres_id = ?",
                [id]
            );

            for (const carta of cartas) {
                await conexion.query(
                    `INSERT INTO sobres_cartas
                    (sobres_id, cartas_id, probabilidad)
                    VALUES (?, ?, 0)`,
                    [
                        id,
                        carta.id
                    ]
                );
            }
        }

        await conexion.commit();

        if (req.file && imagenAnterior[0]?.imagen) {
            const rutaAnterior = path.join(carpetaImagenes, path.basename(imagenAnterior[0].imagen));
            fs.unlink(rutaAnterior, () => {});
        }

        res.json({
            mensaje: "Sobre modificado correctamente"
        });

    } catch (error) {
        await conexion.rollback();
        if (req.file) fs.unlink(req.file.path, () => {});

        console.error("Error al modificar sobre:", error);

        res.status(500).json({
            mensaje: "Error al modificar el sobre"
        });

    } finally {
        conexion.release();
    }
});


// ==========================================
// ELIMINAR SOBRE (ADMINISTRADOR)
// ==========================================

router.delete("/:id", verificarToken, verificarAdmin, async function (req, res) {

    const { id } = req.params;

    const conexion = await db.getConnection();

    try {
        await conexion.beginTransaction();

        const [sobresExistentes] = await conexion.query(
            "SELECT imagen FROM sobres WHERE id = ?", [id]
        );

        await conexion.query(
            "DELETE FROM sobres_cartas WHERE sobres_id = ?",
            [id]
        );

        const [resultado] = await conexion.query(
            "DELETE FROM sobres WHERE id = ?",
            [id]
        );

        if (resultado.affectedRows === 0) {
            await conexion.rollback();

            return res.status(404).json({
                mensaje: "No se encontró el sobre"
            });
        }

        await conexion.commit();

        if (sobresExistentes[0]?.imagen) {
            const rutaImagen = path.join(carpetaImagenes, path.basename(sobresExistentes[0].imagen));
            fs.unlink(rutaImagen, () => {});
        }

        res.json({
            mensaje: "Sobre eliminado correctamente"
        });

    } catch (error) {
        await conexion.rollback();

        console.error("Error al eliminar sobre:", error);

        res.status(500).json({
            mensaje: "Error al eliminar el sobre"
        });

    } finally {
        conexion.release();
    }
});


// ==========================================
// COMPRAR SOBRE
// ==========================================

router.post("/comprar/:id", verificarToken, async function (req, res) {

    const { id } = req.params;
    const usuarioId = req.usuario.id;

    const conexion = await db.getConnection();

    try {
        await conexion.beginTransaction();

        const [sobres] = await conexion.query(
            "SELECT id, nombre, precio FROM sobres WHERE id = ?",
            [id]
        );

        if (sobres.length === 0) {
            await conexion.rollback();

            return res.status(404).json({
                mensaje: "El sobre no existe"
            });
        }

        const sobre = sobres[0];

        const [billeteras] = await conexion.query(
            "SELECT * FROM billetera WHERE usuario_id = ? FOR UPDATE",
            [usuarioId]
        );

        if (billeteras.length === 0) {
            await conexion.rollback();

            return res.status(404).json({
                mensaje: "No se encontró la billetera del usuario"
            });
        }

        const saldo = Number(billeteras[0].saldo);

        if (saldo < Number(sobre.precio)) {
            await conexion.rollback();

            return res.status(400).json({
                mensaje: "No tienes monedas suficientes"
            });
        }

        await conexion.query(
            `UPDATE billetera
            SET saldo = saldo - ?
            WHERE usuario_id = ?`,
            [sobre.precio, usuarioId]
        );

        const [sobresUsuario] = await conexion.query(
            `SELECT id, cantidad
            FROM usuario_sobres
            WHERE usuario_id = ? AND sobre_id = ?
            FOR UPDATE`,
            [usuarioId, id]
        );

        if (sobresUsuario.length > 0) {
            await conexion.query(
                `UPDATE usuario_sobres
                SET cantidad = cantidad + 1
                WHERE id = ?`,
                [sobresUsuario[0].id]
            );

        } else {
            await conexion.query(
                `INSERT INTO usuario_sobres
                (usuario_id, sobre_id, cantidad)
                VALUES (?, ?, 1)`,
                [usuarioId, id]
            );
        }

        await conexion.commit();

        res.json({
            mensaje: "Sobre comprado correctamente",
            sobre: sobre.nombre,
            saldo: saldo - Number(sobre.precio)
        });

    } catch (error) {
        await conexion.rollback();

        console.error("Error al comprar sobre:", error);

        res.status(500).json({
            mensaje: "Error al comprar el sobre"
        });

    } finally {
        conexion.release();
    }
});


// ==========================================
// ABRIR SOBRE
// ==========================================

// Probabilidades base del juego. Si falta una rareza en un sobre,
// sus probabilidades se redistribuyen proporcionalmente entre las disponibles.
const probabilidadesBase = { 1: 70, 2: 25, 3: 5 };

function sortearRareza(rarezasDisponibles) {
    const total = rarezasDisponibles.reduce(
        (suma, rareza) => suma + probabilidadesBase[rareza], 0
    );
    if (total <= 0) throw new Error("El sobre no tiene rarezas válidas.");

    let numero = Math.random() * total;
    for (const rareza of rarezasDisponibles) {
        numero -= probabilidadesBase[rareza];
        if (numero < 0) return rareza;
    }
    return rarezasDisponibles[rarezasDisponibles.length - 1];
}

router.post("/abrir/:id", verificarToken, async function (req, res) {
    const { id } = req.params;
    const usuarioId = req.usuario.id;
    const conexion = await db.getConnection();

    try {
        await conexion.beginTransaction();

        const [sobres] = await conexion.query(
            `SELECT id, nombre, cantidad_carta, categoria_id
             FROM sobres WHERE id = ? FOR UPDATE`, [id]
        );
        if (sobres.length === 0) {
            await conexion.rollback();
            return res.status(404).json({ mensaje: "El sobre no existe" });
        }
        const sobre = sobres[0];

        const [sobresUsuario] = await conexion.query(
            `SELECT id, cantidad FROM usuario_sobres
             WHERE usuario_id = ? AND sobre_id = ? FOR UPDATE`,
            [usuarioId, id]
        );
        if (sobresUsuario.length === 0 || Number(sobresUsuario[0].cantidad) <= 0) {
            await conexion.rollback();
            return res.status(400).json({ mensaje: "No tienes este sobre en tu inventario" });
        }

        const cantidadCartas = Number(sobre.cantidad_carta);
        if (!Number.isInteger(cantidadCartas) || cantidadCartas < 1 || cantidadCartas > 30) {
            await conexion.rollback();
            return res.status(400).json({ mensaje: "La cantidad de cartas del sobre no es válida" });
        }

        // Se consideran únicamente las cartas realmente existentes y de la categoría del sobre.
        const [cartasDisponibles] = await conexion.query(
            `SELECT c.id, c.nombre, c.descripcion, c.imagen, c.precio,
                    c.ataque, c.defensa, c.vida, c.velocidad, c.critico,
                    c.categoria_id, c.rareza_id,
                    cat.nombre AS categoria, r.nombre AS rareza
             FROM sobres_cartas sc
             INNER JOIN cartas c ON c.id = sc.cartas_id
             LEFT JOIN categoria cat ON cat.id = c.categoria_id
             LEFT JOIN rareza r ON r.id = c.rareza_id
             WHERE sc.sobres_id = ? AND c.categoria_id = ?
               AND c.rareza_id IN (1, 2, 3)`,
            [id, sobre.categoria_id]
        );

        if (cartasDisponibles.length === 0) {
            await conexion.rollback();
            return res.status(400).json({
                mensaje: "Este sobre no tiene cartas válidas de su categoría. Revisá las cartas asignadas."
            });
        }

        const cartasPorRareza = {
            1: cartasDisponibles.filter(carta => Number(carta.rareza_id) === 1),
            2: cartasDisponibles.filter(carta => Number(carta.rareza_id) === 2),
            3: cartasDisponibles.filter(carta => Number(carta.rareza_id) === 3)
        };
        const rarezasDisponibles = Object.keys(cartasPorRareza)
            .map(Number)
            .filter(rareza => cartasPorRareza[rareza].length > 0);

        const cartasObtenidas = [];
        for (let i = 0; i < cantidadCartas; i++) {
            const rarezaElegida = sortearRareza(rarezasDisponibles);
            const grupo = cartasPorRareza[rarezaElegida];
            const indice = Math.floor(Math.random() * grupo.length);
            cartasObtenidas.push(grupo[indice]);
        }

        // Consumir exactamente un sobre.
        if (Number(sobresUsuario[0].cantidad) === 1) {
            await conexion.query("DELETE FROM usuario_sobres WHERE id = ?", [sobresUsuario[0].id]);
        } else {
            await conexion.query(
                "UPDATE usuario_sobres SET cantidad = cantidad - 1 WHERE id = ?",
                [sobresUsuario[0].id]
            );
        }

        // Guardar las cartas obtenidas en el inventario del usuario.
        for (const carta of cartasObtenidas) {
            const [cartasUsuario] = await conexion.query(
                `SELECT id, cantidad FROM usuario_cartas
                 WHERE usuario_id = ? AND carta_id = ? FOR UPDATE`,
                [usuarioId, carta.id]
            );
            if (cartasUsuario.length > 0) {
                await conexion.query(
                    "UPDATE usuario_cartas SET cantidad = cantidad + 1 WHERE id = ?",
                    [cartasUsuario[0].id]
                );
            } else {
                await conexion.query(
                    `INSERT INTO usuario_cartas (usuario_id, carta_id, cantidad)
                     VALUES (?, ?, 1)`, [usuarioId, carta.id]
                );
            }
        }

        await conexion.commit();
        return res.json({
            mensaje: "¡Sobre abierto correctamente!",
            sobre: sobre.nombre,
            cartasObtenidas,
            cantidad: cartasObtenidas.length
        });
    } catch (error) {
        await conexion.rollback();
        console.error("Error al abrir sobre:", error);
        return res.status(500).json({ mensaje: "Error al abrir el sobre" });
    } finally {
        conexion.release();
    }
});


// ==========================================
// OBTENER SOBRES DEL INVENTARIO
// ==========================================

router.get("/mis-sobres", verificarToken, async function (req, res) {

    const usuarioId = req.usuario.id;

    try {
        const [sobres] = await db.query(
            `SELECT
                s.id,
                s.nombre,
                s.descripcion,
                s.precio,
                s.cantidad_carta,
                s.categoria_id,
                s.imagen,
                c.nombre AS categoria,
                us.cantidad
            FROM usuario_sobres us
            INNER JOIN sobres s ON us.sobre_id = s.id
            LEFT JOIN categoria c ON s.categoria_id = c.id
            WHERE us.usuario_id = ?
            ORDER BY s.id`,
            [usuarioId]
        );

        res.json(sobres);

    } catch (error) {
        console.error("Error al obtener sobres del usuario:", error);

        res.status(500).json({
            mensaje: "Error al obtener los sobres del inventario"
        });
    }
});


module.exports = router;

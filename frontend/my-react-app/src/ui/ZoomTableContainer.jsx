import PropTypes from "prop-types";
import TableContainer from "@mui/material/TableContainer";
import useTableZoom from "../lib/useTableZoom.js";
import TableZoomControls from "./TableZoomControls.jsx";

export default function ZoomTableContainer({ zoomId, component: Container = TableContainer, className, style, pagination, children, ...props }) {
    const tableZoom = useTableZoom(zoomId);
    return (
        <>
            <div className={pagination ? "table-zoom-toolbar table-zoom-toolbar-with-pagination" : "table-zoom-toolbar"}>
                {pagination}
                <TableZoomControls {...tableZoom} />
            </div>
            <Container {...props} className={["table-zoom-viewport", className].filter(Boolean).join(" ")}
                style={{ ...style, "--table-zoom-scale": tableZoom.zoom / 100 }}>
                {children}
            </Container>
        </>
    );
}

ZoomTableContainer.propTypes = {
    zoomId: PropTypes.string.isRequired,
    component: PropTypes.elementType,
    className: PropTypes.string,
    style: PropTypes.object,
    pagination: PropTypes.node,
    children: PropTypes.node.isRequired,
};

import PropTypes from "prop-types";
import TableContainer from "@mui/material/TableContainer";
import useTableZoom from "../lib/useTableZoom.js";
import TableZoomControls, { TablePageToolbar } from "./TableZoomControls.jsx";

export default function ZoomTableContainer({ zoomId, component: Container = TableContainer, className, style, pagination, pageControls, children, ...props }) {
    const tableZoom = useTableZoom(zoomId);
    const zoomControls = <TableZoomControls {...tableZoom} />;
    return (
        <>
            {pageControls ? <TablePageToolbar {...pageControls} zoomControls={zoomControls} /> :
                <div className={pagination ? "table-zoom-toolbar table-zoom-toolbar-with-pagination" : "table-zoom-toolbar"}>
                    {pagination}
                    {zoomControls}
                </div>}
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
    pageControls: PropTypes.shape({
        page: PropTypes.number.isRequired,
        totalPages: PropTypes.number.isRequired,
        rowsPerPage: PropTypes.number.isRequired,
        pageSizeOptions: PropTypes.arrayOf(PropTypes.number),
        onRowsPerPageChange: PropTypes.func.isRequired,
    }),
    children: PropTypes.node.isRequired,
};
